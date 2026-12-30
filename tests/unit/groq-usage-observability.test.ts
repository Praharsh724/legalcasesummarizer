import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { answerLegalQuestionWithRag } from "@/lib/ai/chains/legal-workflows";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import {
  clearAIUsageAttempts,
  getRecentAIUsageAttempts,
  registerAIUsageSink,
} from "@/lib/ai/telemetry/groq-usage-tracker";

const SimpleSchema = z.object({
  ok: z.boolean(),
  note: z.string(),
});

describe("Phase 6.3A — Centralized Groq Usage Observability", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.DATABASE_URL;
    process.env.GROQ_API_KEY = "gsk_secret_do_not_leak_12345";
    clearAIUsageAttempts();
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("1. records successful generation usage metadata and provider-reported tokens", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ ok: true, note: "done" }) },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 30 },
        }),
        { status: 200 }
      )
    ) as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    const res = await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: SimpleSchema,
      options: {
        telemetry: {
          userId: "user-1",
          documentId: "doc-1",
          processingStage: "filac_facts",
        },
      },
    });

    expect(res.data.ok).toBe(true);
    const attempts = getRecentAIUsageAttempts();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      userId: "user-1",
      documentId: "doc-1",
      processingStage: "filac_facts",
      provider: "groq",
      model: "openai/gpt-oss-120b",
      attemptNumber: 1,
      httpStatus: 200,
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 150,
      tokenSource: "provider",
      success: true,
      errorCategory: null,
    });
    expect(attempts[0]!.requestId).toBeTruthy();
    expect(attempts[0]!.operationId).toBeTruthy();
  });

  it("2 & 6. tracks 429 retry attempts sharing one operationId and distinct requestIds", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
          status: 429,
          headers: { "Retry-After": "0" },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: JSON.stringify({ ok: true, note: "ok" }) },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 15 },
          }),
          { status: 200 }
        )
      ) as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: SimpleSchema,
      options: {
        maxRetries: 2,
        telemetry: { processingStage: "case_qa", userId: "u-2", documentId: "d-2" },
      },
    });

    const attempts = getRecentAIUsageAttempts();
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.operationId).toBe(attempts[1]!.operationId);
    expect(attempts[0]!.requestId).not.toBe(attempts[1]!.requestId);
    expect(attempts[0]).toMatchObject({
      attemptNumber: 1,
      httpStatus: 429,
      success: false,
      errorCategory: "AI_RATE_LIMITED",
      tokenSource: "missing",
    });
    expect(attempts[1]).toMatchObject({
      attemptNumber: 2,
      httpStatus: 200,
      success: true,
      inputTokens: 50,
      outputTokens: 15,
      totalTokens: 65,
    });
  });

  it("3. tracks 5xx retry attempts", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: "Bad gateway" } }), {
          status: 502,
          headers: { "Retry-After": "0" },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                message: { content: JSON.stringify({ ok: true, note: "ok" }) },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 }
        )
      ) as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: SimpleSchema,
      options: { maxRetries: 1, telemetry: { processingStage: "filac_law" } },
    });

    const attempts = getRecentAIUsageAttempts();
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      attemptNumber: 1,
      httpStatus: 502,
      success: false,
      errorCategory: "AI_PROVIDER_ERROR",
    });
    expect(attempts[1]!.success).toBe(true);
  });

  it("4. tracks non-retryable 400 failure with exactly 1 attempt", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "json_validate_failed" } }), {
        status: 400,
      })
    ) as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: SimpleSchema,
        options: { maxRetries: 2, telemetry: { processingStage: "filac_issues" } },
      })
    ).rejects.toThrow();

    const attempts = getRecentAIUsageAttempts();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      attemptNumber: 1,
      httpStatus: 400,
      success: false,
      errorCategory: "AI_PROVIDER_ERROR",
    });
  });

  it("5. tracks timeout (AbortError) attempts", async () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    global.fetch = vi.fn().mockRejectedValue(abortErr) as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: SimpleSchema,
        options: { maxRetries: 0, telemetry: { processingStage: "hierarchical_analysis" } },
      })
    ).rejects.toThrow();

    const attempts = getRecentAIUsageAttempts();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      httpStatus: null,
      success: false,
      errorCategory: "AI_TIMEOUT",
      tokenSource: "missing",
    });
  });

  it("7. handles missing token-usage metadata explicitly without fabricating numbers", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ ok: true, note: "no-usage" }) },
            },
          ],
        }),
        { status: 200 }
      )
    ) as typeof fetch;

    const provider = new OpenAICompatibleProvider("groq");
    const res = await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: SimpleSchema,
    });

    expect(res.usage.source).toBe("missing");
    const attempts = getRecentAIUsageAttempts();
    expect(attempts[0]).toMatchObject({
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      tokenSource: "missing",
      success: true,
    });
  });

  it("8. instruments integration-style RAG workflow calls with rag_query stage", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  answer: "Damages capped at USD 75,000.",
                  extractedFacts: [],
                  legalProvisions: [],
                  modelAnalysis: "Grounded.",
                  limitationsOrGaps: "",
                  citations: [
                    {
                      documentId: "doc-99",
                      documentName: "case.pdf",
                      chunkId: "chunk-1",
                      pageNumber: 2,
                      excerpt: "capped at USD 75,000",
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 90, completion_tokens: 40 },
        }),
        { status: 200 }
      )
    ) as typeof fetch;

    await answerLegalQuestionWithRag({
      question: "What is the damages cap?",
      userId: "user-99",
      passages: [
        {
          chunkId: "chunk-1",
          documentId: "doc-99",
          fileName: "case.pdf",
          pageNumber: 2,
          chunkIndex: 0,
          content: "Damages are capped at USD 75,000.",
          metadata: {},
          similarity: 0.9,
        },
      ],
    });

    const attempts = getRecentAIUsageAttempts();
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      processingStage: "rag_query",
      userId: "user-99",
      documentId: "doc-99",
      success: true,
    });
  });

  it("9. never leaks API keys, prompts, or confidential legal passages in telemetry or logs", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ ok: true, note: "ok" }) },
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8 },
        }),
        { status: 200 }
      )
    ) as typeof fetch;

    const confidentialText = "CONFIDENTIAL_PARTY_NAME_XYZ_12345";
    const provider = new OpenAICompatibleProvider("groq");
    await provider.generateStructured({
      systemPrompt: "SYSTEM_SECRET_INSTRUCTION",
      userPrompt: confidentialText,
      schema: SimpleSchema,
    });

    const serializedAttempts = JSON.stringify(getRecentAIUsageAttempts());
    const serializedLogs = infoSpy.mock.calls.flat().join(" ");
    for (const sensitive of [
      "gsk_secret_do_not_leak_12345",
      confidentialText,
      "SYSTEM_SECRET_INSTRUCTION",
    ]) {
      expect(serializedAttempts).not.toContain(sensitive);
      expect(serializedLogs).not.toContain(sensitive);
    }
  });

  it("10. usage sink/persistence failure never triggers duplicate AI requests", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ ok: true, note: "ok" }) },
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8 },
        }),
        { status: 200 }
      )
    );
    global.fetch = fetchMock as typeof fetch;

    const unsubscribe = registerAIUsageSink(async () => {
      throw new Error("Simulated telemetry DB failure");
    });

    try {
      const provider = new OpenAICompatibleProvider("groq");
      const res = await provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: SimpleSchema,
      });
      expect(res.data.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
});
