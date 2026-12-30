import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  estimateSectionAnalysisTokenBudget,
  SECTION_ANALYSIS_MAX_OUTPUT_TOKENS,
} from "@/lib/ai/analysis/section-analyzer";
import {
  getGroqRateLimitController,
  GroqRateLimitController,
} from "@/lib/ai/providers/groq-rate-limiter";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import {
  clearAIUsageAttempts,
  getRecentAIUsageAttempts,
} from "@/lib/ai/telemetry/groq-usage-tracker";

describe("Phase 6.14.3.1 — Groq Reasoning Token Budget & Truncation Safety", () => {
  beforeEach(() => {
    delete process.env.DATABASE_URL;
    process.env.GROQ_API_KEY = "test-groq-key";
    clearAIUsageAttempts();
    getGroqRateLimitController().reset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends max_completion_tokens=4096 for Groq section analysis and parses valid structured output", async () => {
    expect(SECTION_ANALYSIS_MAX_OUTPUT_TOKENS).toBe(4096);

    let capturedBody: Record<string, unknown> = {};
    const fetchMock = vi.fn().mockImplementation(async (_url, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ ok: true }) },
            },
          ],
          usage: { prompt_tokens: 3400, completion_tokens: 2650 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider("groq");
    const res = await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: z.object({ ok: z.boolean() }),
      options: { maxOutputTokens: SECTION_ANALYSIS_MAX_OUTPUT_TOKENS },
    });

    expect(res.data.ok).toBe(true);
    expect(capturedBody.max_completion_tokens).toBe(4096);
    expect(capturedBody.max_tokens).toBeUndefined();
  });

  it("does not retry HTTP 400 completion-token exhaustion errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message:
              "max completion tokens reached before generating a valid document: the output was truncated to fit max_completion_tokens.",
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider("groq");
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: z.object({ ok: z.boolean() }),
        options: { maxRetries: 2, maxOutputTokens: 4096 },
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "AI_PROVIDER_ERROR",
      retryable: false,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const attempts = getRecentAIUsageAttempts(5);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].httpStatus).toBe(400);
  });

  it("rejects truncated JSON (finish_reason=length), invalid JSON, and schema failures without retries", async () => {
    const provider = new OpenAICompatibleProvider("groq");

    // 1. finish_reason = length
    const lengthMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "length", message: { content: '{"ok":' } }],
          usage: { prompt_tokens: 100, completion_tokens: 4096 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", lengthMock);
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: z.object({ ok: z.boolean() }),
        options: { maxRetries: 2 },
      })
    ).rejects.toMatchObject({ code: "AI_INVALID_RESPONSE", retryable: false });
    expect(lengthMock).toHaveBeenCalledTimes(1);

    // 2. Invalid JSON
    const badJsonMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "{not-json" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", badJsonMock);
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: z.object({ ok: z.boolean() }),
        options: { maxRetries: 2 },
      })
    ).rejects.toMatchObject({ code: "AI_INVALID_RESPONSE", retryable: false });
    expect(badJsonMock).toHaveBeenCalledTimes(1);

    // 3. Schema mismatch
    const schemaMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            { finish_reason: "stop", message: { content: JSON.stringify({ ok: "wrong-type" }) } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", schemaMock);
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: z.object({ ok: z.boolean() }),
        options: { maxRetries: 2 },
      })
    ).rejects.toMatchObject({ code: "AI_INVALID_RESPONSE", retryable: false });
    expect(schemaMock).toHaveBeenCalledTimes(1);
  });

  it("accounts for revised 4096 completion budget in TPM scheduling", async () => {
    vi.useFakeTimers();
    const budget = estimateSectionAnalysisTokenBudget({
      userPrompt: "word ".repeat(2800),
    });
    expect(budget.reservedOutputTokens).toBe(4096);
    expect(budget.estimatedTotalTokens).toBeGreaterThan(6000);

    const ctrl = new GroqRateLimitController({
      maxConcurrent: 1,
      safetyMarginTokens: 400,
    });
    ctrl.recordResponse(
      new Headers({
        "x-ratelimit-limit-tokens": "8000",
        "x-ratelimit-remaining-tokens": "4500",
        "x-ratelimit-reset-tokens": "3s",
      }),
      200
    );

    let acquired = false;
    const p = ctrl.acquire(budget.estimatedTotalTokens).then((rel) => {
      acquired = true;
      return rel;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(acquired).toBe(false);
    await vi.advanceTimersByTimeAsync(2100);
    const rel = await p;
    expect(acquired).toBe(true);
    rel();
  });
});
