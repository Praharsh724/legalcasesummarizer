import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AI_CONFIG, getDefaultChatModel } from "@/lib/ai/config/ai-config";
import {
  OpenAICompatibleProvider,
  zodToStrictJsonSchema,
} from "@/lib/ai/providers/openai-compatible.provider";
import { getAIProvider } from "@/lib/ai/providers/registry";
import { FilacSectionLlmWireSchema } from "@/lib/ai/schemas/filac-summary.schema";
import {
  AIProviderError,
  normalizeAIProviderError,
} from "@/lib/ai/utils/provider-error";
import { getGroqApiKey, isGroqConfigured } from "@/lib/env";

const SampleSchema = z.object({
  title: z.string(),
  count: z.number().int(),
  status: z.enum(["PASS", "FAIL"]),
  notes: z.string().nullable(),
  tags: z.array(z.string()),
});

describe("Phase 2 — Groq text generation integration", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.GROQ_API_KEY = "gsk_test_mock_key_value";
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("configures Groq as the default text-generation provider with openai/gpt-oss-120b", () => {
    expect(AI_CONFIG.defaultProvider).toBe("groq");
    expect(AI_CONFIG.groq.baseUrl).toBe("https://api.groq.com/openai/v1");
    expect(AI_CONFIG.groq.defaultModel).toBe("openai/gpt-oss-120b");
    expect(getDefaultChatModel()).toBe("openai/gpt-oss-120b");
    expect(getAIProvider().name).toBe("groq");
  });

  it("configures Nomic as the active 768-d embedding provider", () => {
    expect(AI_CONFIG.embedding.activeProvider).toBe("nomic-local");
    expect(AI_CONFIG.embedding.nomic.modelId).toBe("nomic-ai/nomic-embed-text-v1.5");
    expect(AI_CONFIG.embedding.nomic.dimensions).toBe(768);
    expect(getAIProvider().name).toBe("groq");
  });

  it("validates GROQ_API_KEY presence cleanly", () => {
    expect(isGroqConfigured()).toBe(true);
    expect(getGroqApiKey()).toBe("gsk_test_mock_key_value");

    delete process.env.GROQ_API_KEY;
    expect(isGroqConfigured()).toBe(false);
    expect(() => getGroqApiKey()).toThrow(/GROQ_API_KEY/);
  });

  it("converts Zod schemas into strict JSON Schema for Groq", () => {
    const jsonSchema = zodToStrictJsonSchema(SampleSchema);
    expect(jsonSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["title", "count", "status", "notes", "tags"],
      properties: {
        title: { type: "string" },
        count: { type: "integer" },
        status: { type: "string", enum: ["PASS", "FAIL"] },
        notes: { type: ["string", "null"] },
        tags: { type: "array", items: { type: "string" } },
      },
    });
  });

  it("sends strict json_schema request to Groq and parses structured output", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  title: "Order",
                  count: 2,
                  status: "PASS",
                  notes: null,
                  tags: ["civil"],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 45, completion_tokens: 20 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    global.fetch = fetchMock as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    const res = await provider.generateStructured({
      systemPrompt: "Extract structured data.",
      userPrompt: "Input text.",
      schema: SampleSchema,
    });

    expect(res.provider).toBe("groq");
    expect(res.modelName).toBe("openai/gpt-oss-120b");
    expect(res.usage).toMatchObject({ tokensIn: 45, tokensOut: 20 });
    expect(res.data).toEqual({
      title: "Order",
      count: 2,
      status: "PASS",
      notes: null,
      tags: ["civil"],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.groq.com/openai/v1/chat/completions");
    const parsedBody = JSON.parse(String(init.body));
    expect(parsedBody.model).toBe("openai/gpt-oss-120b");
    expect(parsedBody.response_format.type).toBe("json_schema");
    expect(parsedBody.response_format.json_schema.strict).toBe(true);
  });

  it("retries transient 429 errors with Retry-After and succeeds when recovered", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: "Rate limit exceeded" } }),
          { status: 429, headers: { "Retry-After": "0" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    title: "Recovered",
                    count: 1,
                    status: "PASS",
                    notes: null,
                    tags: [],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 }
        )
      );
    global.fetch = fetchMock as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    const res = await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: SampleSchema,
      options: { maxRetries: 2 },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.data.title).toBe("Recovered");
  });

  it("does NOT retry non-retryable 401/402/400 errors and normalizes them", async () => {
    for (const [status, expectedCode] of [
      [401, "AI_AUTH_ERROR"],
      [402, "AI_BILLING_REQUIRED"],
      [400, "AI_PROVIDER_ERROR"],
    ] as const) {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { message: `Err ${status}` } }), {
          status,
        })
      );
      global.fetch = fetchMock as typeof fetch;

      const provider = new OpenAICompatibleProvider("groq");
      await expect(
        provider.generateStructured({
          systemPrompt: "Sys",
          userPrompt: "User",
          schema: SampleSchema,
          options: { maxRetries: 2 },
        })
      ).rejects.toMatchObject({
        name: "AIProviderError",
        provider: "groq",
        code: expectedCode,
        statusCode: status,
        retryable: false,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("throws AI_INVALID_RESPONSE without retrying on empty, truncated, or malformed JSON", async () => {
    const provider = new OpenAICompatibleProvider("groq");

    for (const payload of [
      { choices: [{ finish_reason: "length", message: { content: "{}" } }] },
      { choices: [{ finish_reason: "stop", message: { content: "" } }] },
      { choices: [{ finish_reason: "stop", message: { content: "{not-json" } }] },
      { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ title: 123 }) } }] },
    ]) {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(new Response(JSON.stringify(payload), { status: 200 }));
      global.fetch = fetchMock as typeof fetch;

      try {
        await provider.generateStructured({
          systemPrompt: "Sys",
          userPrompt: "User",
          schema: SampleSchema,
          options: { maxRetries: 2 },
        });
        throw new Error("Expected AIProviderError");
      } catch (err) {
        expect(err).toBeInstanceOf(AIProviderError);
        expect((err as AIProviderError).code).toBe("AI_INVALID_RESPONSE");
        expect((err as AIProviderError).retryable).toBe(false);
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("exhausts bounded retries on persistent 503 errors", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "Service unavailable" } }), {
          status: 503,
          headers: { "Retry-After": "0" },
        })
      )
    );
    global.fetch = fetchMock as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: SampleSchema,
        options: { maxRetries: 2 },
      })
    ).rejects.toMatchObject({
      provider: "groq",
      code: "AI_PROVIDER_ERROR",
      statusCode: 503,
      retryable: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("preserves exact FILAC attribution enum in strict JSON Schema and rejects invalid attribution", async () => {
    const filacJsonSchema = zodToStrictJsonSchema(FilacSectionLlmWireSchema) as {
      properties: {
        claims: {
          items: {
            properties: {
              attribution: { type: string; enum: string[] };
              category: { type: string; enum: string[] };
              confidence: { type: string; enum: string[] };
            };
          };
        };
      };
    };

    const claimProps = filacJsonSchema.properties.claims.items.properties;
    expect(claimProps.attribution.enum).toEqual([
      "PARTY_ALLEGATION",
      "COUNSEL_ARGUMENT",
      "COURT_OBSERVATION",
      "JUDICIAL_FINDING",
      "PROCEDURAL_RECORD",
    ]);
    expect(claimProps.confidence.enum).toEqual(["HIGH", "MEDIUM", "LOW"]);

    // Valid attribution passes
    const validPayload = {
      summaryText: "The Court found breach of contract.",
      claims: [
        {
          claimId: "c1",
          statement: "Defendant failed to deliver goods within 30 days.",
          category: "JUDICIAL_FINDINGS",
          attribution: "JUDICIAL_FINDING",
          confidence: "HIGH",
          findingIds: ["f1"],
        },
      ],
      missingEvidenceNotes: [],
    };
    expect(FilacSectionLlmWireSchema.safeParse(validPayload).success).toBe(true);

    // Unsupported attribution is strictly rejected (never silently mapped)
    const invalidPayload = {
      ...validPayload,
      claims: [{ ...validPayload.claims[0], attribution: "FACT" }],
    };
    expect(FilacSectionLlmWireSchema.safeParse(invalidPayload).success).toBe(false);

    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(invalidPayload) },
            },
          ],
        }),
        { status: 200 }
      )
    ) as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: FilacSectionLlmWireSchema,
      })
    ).rejects.toMatchObject({
      code: "AI_INVALID_RESPONSE",
      retryable: false,
    });
  });

  it("prioritizes HTTP status codes over billing URLs in error normalization", () => {
    const err429WithBillingUrl = normalizeAIProviderError(
      new Error(
        "HTTP 429: Rate limit reached. Visit https://console.groq.com/settings/billing to upgrade."
      ),
      "groq"
    );
    expect(err429WithBillingUrl).toMatchObject({
      code: "AI_RATE_LIMITED",
      statusCode: 429,
      retryable: true,
    });

    const err429Plain = normalizeAIProviderError(
      new Error("HTTP 429: Too many requests"),
      "groq"
    );
    expect(err429Plain).toMatchObject({
      code: "AI_RATE_LIMITED",
      statusCode: 429,
      retryable: true,
    });

    const err402 = normalizeAIProviderError(
      new Error("HTTP 402: Payment required"),
      "groq"
    );
    expect(err402).toMatchObject({
      code: "AI_BILLING_REQUIRED",
      statusCode: 402,
      retryable: false,
    });

    const err401 = normalizeAIProviderError(new Error("HTTP 401: Unauthorized"), "groq");
    expect(err401).toMatchObject({ code: "AI_AUTH_ERROR", statusCode: 401, retryable: false });

    const err403 = normalizeAIProviderError(new Error("HTTP 403: Forbidden"), "groq");
    expect(err403).toMatchObject({ code: "AI_AUTH_ERROR", statusCode: 403, retryable: false });

    const err400 = normalizeAIProviderError(
      new Error("HTTP 400: json_validate_failed"),
      "groq"
    );
    expect(err400).toMatchObject({
      code: "AI_PROVIDER_ERROR",
      statusCode: 400,
      retryable: false,
    });

    const err500 = normalizeAIProviderError(
      new Error("HTTP 500: Internal server error"),
      "groq"
    );
    expect(err500).toMatchObject({
      code: "AI_PROVIDER_ERROR",
      statusCode: 500,
      retryable: true,
    });

    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    const errTimeout = normalizeAIProviderError(abortErr, "groq");
    expect(errTimeout).toMatchObject({
      code: "AI_TIMEOUT",
      statusCode: 504,
      retryable: true,
    });
  });

  it("retries HTTP 429 containing a billing URL instead of failing as 402", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message:
                "Rate limit exceeded. Check https://console.groq.com/settings/billing",
            },
          }),
          { status: 429, headers: { "Retry-After": "0" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    title: "Ok",
                    count: 1,
                    status: "PASS",
                    notes: null,
                    tags: [],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 }
        )
      );
    global.fetch = fetchMock as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    const res = await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: SampleSchema,
      options: { maxRetries: 2 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.data.title).toBe("Ok");
  });
});
