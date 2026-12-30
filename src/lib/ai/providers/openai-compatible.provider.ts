import crypto from "crypto";
import type { z } from "zod";
import {
  AI_CONFIG,
  getProviderApiKey,
  isProviderConfigured,
} from "@/lib/ai/config/ai-config";
import { countLegalTokens } from "@/lib/ai/analysis/tokenizer";
import {
  getGroqRateLimitController,
  parseRateLimitDurationMs,
} from "@/lib/ai/providers/groq-rate-limiter";
import {
  recordAIUsageAttempt,
  type AIUsageRateLimitMetadata,
} from "@/lib/ai/telemetry/groq-usage-tracker";
import { ensureDurableAIUsageSinkRegistered } from "@/lib/ai/telemetry/postgres-usage-sink";
import type {
  AIProviderAdapter,
  AIProviderName,
  AIRequestOptions,
  StructuredGenerationResult,
} from "@/lib/ai/types";
import {
  AIProviderError,
  normalizeAIProviderError,
} from "@/lib/ai/utils/provider-error";

type OpenAICompatibleProviderName = AIProviderName;

type JsonSchemaObject = Record<string, unknown>;

function unwrapZodType(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  isOptional: boolean;
  isNullable: boolean;
  description?: string;
} {
  let current: z.ZodTypeAny = schema;
  let isOptional = false;
  let isNullable = false;
  let description = current.description;

  while (current?._def) {
    const def = current._def as {
      typeName?: string;
      innerType?: z.ZodTypeAny;
      schema?: z.ZodTypeAny;
      description?: string;
    };
    if (!description && def.description) {
      description = def.description;
    }
    if (def.typeName === "ZodOptional" || def.typeName === "ZodDefault") {
      isOptional = true;
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === "ZodNullable") {
      isNullable = true;
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }
    if (def.typeName === "ZodEffects" && def.schema) {
      current = def.schema;
      continue;
    }
    break;
  }

  return { inner: current, isOptional, isNullable, description };
}

/**
 * Converts a Zod v3 schema into a strict JSON Schema compatible with Groq's
 * `response_format: { type: "json_schema", json_schema: { strict: true } }`.
 */
export function zodToStrictJsonSchema(schema: z.ZodTypeAny): JsonSchemaObject {
  const { inner, isOptional, isNullable, description } = unwrapZodType(schema);
  const def = inner._def as {
    typeName?: string;
    shape?: () => Record<string, z.ZodTypeAny>;
    type?: z.ZodTypeAny;
    values?: readonly string[];
    options?: z.ZodTypeAny[];
    value?: unknown;
    checks?: Array<{ kind: string }>;
  };

  let base: JsonSchemaObject;

  switch (def.typeName) {
    case "ZodString":
      base = { type: "string" };
      break;
    case "ZodNumber": {
      const isInt = def.checks?.some((c) => c.kind === "int");
      base = { type: isInt ? "integer" : "number" };
      break;
    }
    case "ZodBoolean":
      base = { type: "boolean" };
      break;
    case "ZodLiteral":
      base = {
        type:
          typeof def.value === "number"
            ? "number"
            : typeof def.value === "boolean"
              ? "boolean"
              : "string",
        enum: [def.value],
      };
      break;
    case "ZodEnum":
      base = {
        type: "string",
        enum: Array.isArray(def.values) ? [...def.values] : [],
      };
      break;
    case "ZodArray":
      base = {
        type: "array",
        items: def.type ? zodToStrictJsonSchema(def.type) : { type: "string" },
      };
      break;
    case "ZodObject": {
      const shape = typeof def.shape === "function" ? def.shape() : {};
      const properties: Record<string, JsonSchemaObject> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape)) {
        properties[key] = zodToStrictJsonSchema(fieldSchema);
        required.push(key);
      }
      base = {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      };
      break;
    }
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const options = Array.isArray(def.options) ? def.options : [];
      base = {
        anyOf: options.map((opt) => zodToStrictJsonSchema(opt)),
      };
      break;
    }
    default:
      base = { type: "string" };
      break;
  }

  if (description) {
    base.description = description;
  }

  if (isNullable || isOptional) {
    if (typeof base.type === "string") {
      return {
        ...base,
        type: [base.type, "null"],
      };
    }
    return {
      anyOf: [base, { type: "null" }],
    };
  }

  return base;
}

function stripNullsForOptionalFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripNullsForOptionalFields);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== null) {
        out[k] = stripNullsForOptionalFields(v);
      }
    }
    return out;
  }
  return value;
}

function computeBackoffMs(
  attempt: number,
  retryAfterMs: number | null,
  maxWaitMs = 120_000
): number {
  if (retryAfterMs !== null) {
    const jitterMs = Math.floor(Math.random() * 200);
    return Math.min(retryAfterMs + jitterMs, maxWaitMs);
  }
  const baseMs = 500 * Math.pow(2, attempt);
  const jitterMs = Math.floor(Math.random() * 250);
  return Math.min(baseMs + jitterMs, Math.min(10_000, maxWaitMs));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Adapter for Groq, OpenRouter, and OpenAI-compatible chat-completions APIs.
 */
export class OpenAICompatibleProvider implements AIProviderAdapter {
  constructor(
    public readonly name: OpenAICompatibleProviderName,
    private readonly baseUrl?: string,
    private readonly defaultModel?: string
  ) {}

  isAvailable(): boolean {
    return isProviderConfigured(this.name);
  }

  private resolveEndpoint(): { url: string; modelName: string } {
    if (this.name === "groq") {
      return {
        url: `${AI_CONFIG.groq.baseUrl}/chat/completions`,
        modelName: AI_CONFIG.groq.defaultModel,
      };
    }
    if (this.name === "openrouter") {
      return {
        url: `${AI_CONFIG.openrouter.baseUrl}/chat/completions`,
        modelName: AI_CONFIG.openrouter.defaultModel,
      };
    }
    const customBase =
      this.baseUrl ??
      process.env.OPENAI_COMPATIBLE_BASE_URL ??
      "https://api.openai.com/v1";
    return {
      url: `${customBase.replace(/\/$/, "")}/chat/completions`,
      modelName: this.defaultModel ?? "gpt-4o-mini",
    };
  }

  async generateStructured<TSchema extends z.ZodTypeAny>(params: {
    systemPrompt: string;
    userPrompt: string;
    schema: TSchema;
    options?: AIRequestOptions;
  }): Promise<StructuredGenerationResult<z.infer<TSchema>>> {
    const apiKey = getProviderApiKey(this.name);
    if (!apiKey) {
      throw new AIProviderError({
        provider: this.name,
        code: "AI_AUTH_ERROR",
        statusCode: 401,
        message: `API key for provider "${this.name}" is not configured.`,
        retryable: false,
      });
    }

    const endpoint = this.resolveEndpoint();
    const modelName = params.options?.modelName ?? endpoint.modelName;
    const timeoutMs =
      params.options?.timeoutMs ?? AI_CONFIG.groq.timeoutMs;
    const maxRetries = Math.max(
      0,
      Math.min(params.options?.maxRetries ?? AI_CONFIG.groq.maxRetries, 3)
    );
    const jsonSchema = zodToStrictJsonSchema(params.schema);
    const startedAt = Date.now();
    ensureDurableAIUsageSinkRegistered();
    const operationId =
      params.options?.telemetry?.operationId ?? crypto.randomUUID();
    const telemetryUserId = params.options?.telemetry?.userId ?? null;
    const telemetryDocumentId = params.options?.telemetry?.documentId ?? null;
    const telemetryStage =
      params.options?.telemetry?.processingStage ?? "unknown";

    const maxOutputTokens =
      params.options?.maxOutputTokens ?? AI_CONFIG.groq.maxOutputTokens;
    const estimatedRequestTokens =
      countLegalTokens(params.systemPrompt) +
      countLegalTokens(params.userPrompt) +
      Math.ceil(JSON.stringify(jsonSchema).length / 4) +
      maxOutputTokens;

    let lastError: AIProviderError | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const attemptNumber = attempt + 1;
      const requestId = crypto.randomUUID();
      const attemptStartedAt = Date.now();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | null = null;
      let attemptRecorded = false;

      const emitAttempt = async (fields: {
        httpStatus: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
        success: boolean;
        errorCategory: string | null;
        rateLimit?: AIUsageRateLimitMetadata | null;
      }) => {
        if (attemptRecorded) return;
        attemptRecorded = true;
        const hasTokens =
          fields.inputTokens !== null || fields.outputTokens !== null;
        const totalTokens =
          fields.inputTokens !== null && fields.outputTokens !== null
            ? fields.inputTokens + fields.outputTokens
            : fields.inputTokens ?? fields.outputTokens;
        await recordAIUsageAttempt({
          requestId,
          operationId,
          userId: telemetryUserId,
          documentId: telemetryDocumentId,
          processingStage: telemetryStage,
          provider: this.name,
          model: modelName,
          attemptNumber,
          httpStatus: fields.httpStatus,
          inputTokens: fields.inputTokens,
          outputTokens: fields.outputTokens,
          totalTokens,
          tokenSource: hasTokens ? "provider" : "missing",
          durationMs: Date.now() - attemptStartedAt,
          success: fields.success,
          errorCategory: fields.errorCategory,
          ...(fields.rateLimit !== undefined
            ? { rateLimit: fields.rateLimit }
            : {}),
          timestamp: new Date().toISOString(),
        });
      };

      const rateLimiter =
        this.name === "groq" ? getGroqRateLimitController() : null;
      let releaseSlot: ((actualTokensUsed?: number | null) => void) | null = null;
      let actualTotalTokensUsed: number | null = null;

      try {
        if (rateLimiter) {
          releaseSlot = await rateLimiter.acquire(estimatedRequestTokens);
        }
        // Start HTTP request timeout only after acquiring the rate-limit slot
        timer = setTimeout(() => controller.abort(), timeoutMs);
        const res = await fetch(endpoint.url, {
          method: "POST",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: modelName,
            temperature:
              params.options?.temperature ?? AI_CONFIG.groq.temperature,
            ...(this.name === "groq"
              ? {
                  max_completion_tokens: maxOutputTokens,
                  ...(params.options?.reasoningEffort
                    ? { reasoning_effort: params.options.reasoningEffort }
                    : {}),
                }
              : { max_tokens: maxOutputTokens }),
            response_format: {
              type: "json_schema",
              json_schema: {
                name: "response_schema",
                strict: true,
                schema: jsonSchema,
              },
            },
            messages: [
              {
                role: "system",
                content: `${params.systemPrompt}\nRespond ONLY with valid JSON matching the required schema.`,
              },
              { role: "user", content: params.userPrompt },
            ],
          }),
        });

        const rlHeaders = rateLimiter?.recordResponse(res.headers, res.status);

        if (!res.ok) {
          let detail = `HTTP ${res.status}`;
          try {
            const errBody = (await res.json()) as {
              error?: { message?: string; code?: string };
            };
            if (errBody?.error?.message) {
              detail = `HTTP ${res.status}: ${errBody.error.message}`;
            }
          } catch {
            // Ignore non-JSON error body
          }

          const providerErr = normalizeAIProviderError(
            new Error(detail),
            this.name
          );
          await emitAttempt({
            httpStatus: res.status,
            inputTokens: null,
            outputTokens: null,
            success: false,
            errorCategory: providerErr.code,
            rateLimit: rlHeaders ?? null,
          });

          if (providerErr.retryable && attempt < maxRetries) {
            lastError = providerErr;
            const retryAfterMs =
              rlHeaders?.plannedWaitMs ??
              rlHeaders?.retryAfterMs ??
              rlHeaders?.resetTokensMs ??
              rlHeaders?.resetRequestsMs ??
              parseRateLimitDurationMs(res.headers.get("retry-after"));
            const maxWaitMs = rateLimiter?.maxWaitMs ?? 120_000;
            if (retryAfterMs !== null && retryAfterMs > maxWaitMs) {
              throw new AIProviderError({
                provider: this.name,
                code: "AI_RATE_LIMITED",
                statusCode: 429,
                message: `Groq rate-limit reset (${Math.ceil(retryAfterMs / 1000)}s) exceeds maximum permitted wait (${Math.ceil(maxWaitMs / 1000)}s). Completed segments are checkpointed for later recovery.`,
                retryable: false,
              });
            }
            await sleep(computeBackoffMs(attempt, retryAfterMs, maxWaitMs));
            continue;
          }
          throw providerErr;
        }

        const json = (await res.json()) as {
          choices?: Array<{
            message?: { content?: string | null };
            finish_reason?: string;
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };

        const rawIn =
          typeof json.usage?.prompt_tokens === "number"
            ? json.usage.prompt_tokens
            : null;
        const rawOut =
          typeof json.usage?.completion_tokens === "number"
            ? json.usage.completion_tokens
            : null;
        if (rawIn !== null || rawOut !== null) {
          actualTotalTokensUsed = (rawIn ?? 0) + (rawOut ?? 0);
        }

        const choice = json.choices?.[0];
        if (choice?.finish_reason === "length") {
          await emitAttempt({
            httpStatus: res.status,
            inputTokens: rawIn,
            outputTokens: rawOut,
            success: false,
            errorCategory: "AI_INVALID_RESPONSE",
          });
          throw new AIProviderError({
            provider: this.name,
            code: "AI_INVALID_RESPONSE",
            statusCode: 502,
            message: `Provider "${this.name}" truncated the structured JSON response at max_tokens.`,
            retryable: false,
          });
        }

        const rawText = choice?.message?.content;
        if (!rawText || rawText.trim() === "") {
          await emitAttempt({
            httpStatus: res.status,
            inputTokens: rawIn,
            outputTokens: rawOut,
            success: false,
            errorCategory: "AI_INVALID_RESPONSE",
          });
          throw new AIProviderError({
            provider: this.name,
            code: "AI_INVALID_RESPONSE",
            statusCode: 502,
            message: `Provider "${this.name}" returned an empty response.`,
            retryable: false,
          });
        }

        let rawParsed: unknown;
        try {
          rawParsed = JSON.parse(rawText);
        } catch (parseErr) {
          await emitAttempt({
            httpStatus: res.status,
            inputTokens: rawIn,
            outputTokens: rawOut,
            success: false,
            errorCategory: "AI_INVALID_RESPONSE",
          });
          throw new AIProviderError({
            provider: this.name,
            code: "AI_INVALID_RESPONSE",
            statusCode: 502,
            message: `Provider "${this.name}" returned invalid JSON: ${
              parseErr instanceof Error ? parseErr.message : String(parseErr)
            }`,
            retryable: false,
          });
        }

        const directValidation = params.schema.safeParse(rawParsed);
        const finalResult = directValidation.success
          ? directValidation
          : params.schema.safeParse(stripNullsForOptionalFields(rawParsed));

        if (!finalResult.success) {
          await emitAttempt({
            httpStatus: res.status,
            inputTokens: rawIn,
            outputTokens: rawOut,
            success: false,
            errorCategory: "AI_INVALID_RESPONSE",
          });
          throw new AIProviderError({
            provider: this.name,
            code: "AI_INVALID_RESPONSE",
            statusCode: 502,
            message: `Provider "${this.name}" response failed schema validation: ${finalResult.error.issues
              .map((iss) => `${iss.path.join(".")}: ${iss.message}`)
              .join("; ")}`,
            retryable: false,
          });
        }

        await emitAttempt({
          httpStatus: res.status,
          inputTokens: rawIn,
          outputTokens: rawOut,
          success: true,
          errorCategory: null,
          rateLimit: rlHeaders ?? null,
        });

        return {
          data: finalResult.data,
          provider: this.name,
          modelName,
          usage: {
            tokensIn: rawIn ?? 0,
            tokensOut: rawOut ?? 0,
            source: rawIn !== null || rawOut !== null ? "provider" : "missing",
          },
          durationMs: Date.now() - startedAt,
        };
      } catch (err) {
        const normalized = normalizeAIProviderError(err, this.name);
        await emitAttempt({
          httpStatus: null,
          inputTokens: null,
          outputTokens: null,
          success: false,
          errorCategory: normalized.code,
        });
        if (normalized.retryable && attempt < maxRetries) {
          lastError = normalized;
          await sleep(computeBackoffMs(attempt, null));
          continue;
        }
        throw normalized;
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
        releaseSlot?.(actualTotalTokensUsed);
      }
    }

    throw (
      lastError ??
      new AIProviderError({
        provider: this.name,
        code: "AI_PROVIDER_ERROR",
        statusCode: 502,
        message: `Provider "${this.name}" failed after ${maxRetries + 1} attempts.`,
        retryable: false,
      })
    );
  }
}
