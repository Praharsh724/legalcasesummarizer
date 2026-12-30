import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import {
  clearAIUsageAttempts,
  registerAIUsageSink,
} from "@/lib/ai/telemetry/groq-usage-tracker";
import {
  createPostgresAIUsageSink,
  flushDurableAIUsageWrites,
} from "@/lib/ai/telemetry/postgres-usage-sink";
import { PrismaAIUsageAttemptRepository } from "@/lib/repositories/ai-usage-attempt.repository";

const SimpleSchema = z.object({ ok: z.boolean() });

describe("Phase 6.3A.2.2 — Durable PostgreSQL Telemetry Sink (Unit)", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.DATABASE_URL;
    process.env.GROQ_API_KEY = "gsk_test_mock_key";
    clearAIUsageAttempts();
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("maps and persists telemetry records idempotently via PrismaAIUsageAttemptRepository", async () => {
    const executeRaw = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const repo = new PrismaAIUsageAttemptRepository({
      $executeRaw: executeRaw,
    } as never);

    const record = {
      requestId: "11111111-1111-4111-8111-111111111111",
      operationId: "22222222-2222-4222-8222-222222222222",
      userId: "33333333-3333-4333-8333-333333333333",
      documentId: "44444444-4444-4444-8444-444444444444",
      processingStage: "filac_facts" as const,
      provider: "groq" as const,
      model: "openai/gpt-oss-120b",
      attemptNumber: 1,
      httpStatus: 200,
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      tokenSource: "provider" as const,
      durationMs: 250,
      success: true,
      errorCategory: null,
      timestamp: "2026-12-29T10:00:00.000Z",
    };

    expect(await repo.recordAttempt(record)).toBe(true);
    // Duplicate request_id returns false (ON CONFLICT DO NOTHING)
    expect(await repo.recordAttempt(record)).toBe(false);
    expect(executeRaw).toHaveBeenCalledTimes(2);
  });

  it("does not break Groq operations or duplicate requests when database is unavailable", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify({ ok: true }) },
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 5 },
        }),
        { status: 200 }
      )
    );
    global.fetch = fetchMock as typeof fetch;

    const failingSink = createPostgresAIUsageSink(() => ({
      recordAttempt: vi.fn().mockRejectedValue(new Error("ECONNREFUSED postgres")),
      listByUser: vi.fn(),
      listByOperationForUser: vi.fn(),
      summarizeForUser: vi.fn(),
    }));
    const unsubscribe = registerAIUsageSink(failingSink);

    try {
      const provider = new OpenAICompatibleProvider("groq");
      const res = await provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: SimpleSchema,
        options: {
          telemetry: {
            userId: "33333333-3333-4333-8333-333333333333",
            processingStage: "case_qa",
          },
        },
      });
      await flushDurableAIUsageWrites();

      expect(res.data.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[AI_USAGE_PERSIST_ERROR]",
        expect.stringContaining("ECONNREFUSED postgres")
      );
    } finally {
      unsubscribe();
    }
  });

  it("enforces explicit userId filtering in repository read and summary methods", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const repo = new PrismaAIUsageAttemptRepository({
      $queryRaw: queryRaw,
    } as never);

    await repo.listByUser({
      userId: "33333333-3333-4333-8333-333333333333",
      documentId: "44444444-4444-4444-8444-444444444444",
      processingStage: "case_qa",
    });
    await repo.listByOperationForUser({
      operationId: "22222222-2222-4222-8222-222222222222",
      userId: "33333333-3333-4333-8333-333333333333",
    });
    const summary = await repo.summarizeForUser({
      userId: "33333333-3333-4333-8333-333333333333",
    });

    expect(queryRaw).toHaveBeenCalledTimes(3);
    expect(summary).toEqual({
      totalAttempts: 0,
      successfulAttempts: 0,
      failedAttempts: 0,
      totalTokensIn: 0,
      totalTokensOut: 0,
    });
  });
});
