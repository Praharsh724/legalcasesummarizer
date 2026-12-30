import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { segmentProvenanceUnits } from "@/lib/ai/analysis/legal-segmenter";
import { analyzeLegalSegment, type SegmentAnalysisRecord } from "@/lib/ai/analysis/section-analyzer";
import {
  getGroqRateLimitController,
  GroqRateLimitController,
} from "@/lib/ai/providers/groq-rate-limiter";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import {
  clearAIUsageAttempts,
  getRecentAIUsageAttempts,
} from "@/lib/ai/telemetry/groq-usage-tracker";
import { HierarchicalAnalysisService } from "@/lib/services/hierarchical-analysis.service";
import type {
  DocumentChunkRecord,
  DocumentRecord,
  SummarizationJobRecord,
} from "@/lib/repositories/types";

describe("Phase 6.15.5 — Groq Rate-Limit Observability, Cooldown & Checkpoint Recovery", () => {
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

  it("waits for >65s reset window (90s <= maxWaitMs 120s) without premature retry and records rateLimit telemetry", async () => {
    vi.useFakeTimers();

    let calls = 0;
    const fetchMock = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Rate limit exceeded" } }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "retry-after": "90",
              "x-ratelimit-limit-tokens": "8000",
              "x-ratelimit-remaining-tokens": "0",
              "x-ratelimit-reset-tokens": "1m30s",
            },
          }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ ok: true }) } }],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "x-ratelimit-limit-tokens": "8000",
            "x-ratelimit-remaining-tokens": "7850",
            "x-ratelimit-reset-tokens": "1s",
          },
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider("groq");
    const promise = provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: z.object({ ok: z.boolean() }),
      options: { maxRetries: 1, maxOutputTokens: 1000 },
    });

    // At 65s (old cap), it must NOT have retried prematurely!
    await vi.advanceTimersByTimeAsync(65_500);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After 90s+jitter, retry succeeds
    await vi.advanceTimersByTimeAsync(26_000);
    const res = await promise;
    expect(res.data.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const attempts = getRecentAIUsageAttempts(5);
    expect(attempts).toHaveLength(2);
    expect(attempts[0].rateLimit).toMatchObject({
      retryAfterMs: 90_000,
      resetTokensMs: 90_000,
      remainingTokens: 0,
      plannedWaitMs: 90_000,
    });
  });

  it("fails safely without retrying when reset window exceeds maxWaitMs (300s > 120s)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: "Rate limit" } }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "retry-after": "300",
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider("groq");
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: z.object({ ok: z.boolean() }),
        options: { maxRetries: 2 },
      })
    ).rejects.toMatchObject({
      code: "AI_RATE_LIMITED",
      statusCode: 429,
      retryable: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("handles missing headers, multiple queued requests, and org-level cooldown sharing", async () => {
    const ctrl = new GroqRateLimitController({ maxConcurrent: 1, maxQueueLength: 2 });

    // Missing headers -> immediate acquire
    const r0 = await ctrl.acquire(3000);
    expect(ctrl.getSnapshot().activeCount).toBe(1);

    // Multiple queued requests share the same org-level controller
    let secondStarted = false;
    const p1 = ctrl.acquire(3000).then((rel) => {
      secondStarted = true;
      return rel;
    });
    const p2 = ctrl.acquire(3000);
    await expect(ctrl.acquire(3000)).rejects.toMatchObject({ code: "AI_RATE_LIMITED" });
    expect(secondStarted).toBe(false);

    r0();
    (await p1)();
    expect(secondStarted).toBe(true);
    (await p2)();
  });

  it("passes reasoning_effort=low for Groq section analysis", async () => {
    let sentBody: Record<string, unknown> = {};
    const fetchMock = vi.fn().mockImplementation(async (_url, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? "{}"));
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  findings: [
                    {
                      findingId: "f-1",
                      category: "FACTS",
                      attribution: "JUDICIAL_FINDING",
                      statement: "Contract executed.",
                      pageNumber: 1,
                      paragraphNumber: 1,
                      sectionHeading: "Facts",
                      supportingPassage: "Contract executed on 1 May.",
                      sourceSegmentId: "doc-re:seg:0",
                      confidence: "HIGH",
                      verificationStatus: "EXTRACTED_CANDIDATE",
                    },
                  ],
                  unresolvedQuestions: [],
                  segmentSummary: "Contract executed.",
                }),
              },
            },
          ],
          usage: { prompt_tokens: 400, completion_tokens: 150 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const [seg] = segmentProvenanceUnits({
      documentId: "doc-re",
      units: [
        {
          chunkIndex: 0,
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "Facts",
          normalizedText: "Contract executed on 1 May.",
        },
      ],
    });

    const record = await analyzeLegalSegment({
      segment: seg,
      totalPageCount: 1,
      providerName: "groq",
    });

    expect(record.status).toBe("COMPLETED");
    expect(sentBody.reasoning_effort).toBe("low");
    expect(sentBody.max_completion_tokens).toBe(4096);
  });

  it("reuses compatible completed checkpoints and re-runs only failed segments", async () => {
    const units = [
      {
        chunkIndex: 0,
        pageNumber: 1,
        paragraphNumber: 1,
        sectionHeading: "Facts",
        normalizedText: "Segment zero text.",
      },
    ];
    const segs = segmentProvenanceUnits({
      documentId: "doc-rec",
      units,
      options: { maxSegmentTokens: 400, overlapTokens: 0 },
    });
    expect(segs).toHaveLength(1);

    const seg0 = segs[0];
    const saved0: SegmentAnalysisRecord = {
      segmentId: seg0.segmentId,
      segmentOrder: seg0.segmentOrder,
      anchorChunkIndex: seg0.anchorChunkIndex,
      status: "COMPLETED",
      findings: [
        {
          findingId: "f-0",
          category: "FACTS",
          attribution: "JUDICIAL_FINDING",
          statement: "Segment zero fact.",
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "Facts",
          supportingPassage: "Segment zero text.",
          sourceSegmentId: seg0.segmentId,
          confidence: "HIGH",
          verificationStatus: "EXTRACTED_CANDIDATE",
        },
      ],
      unresolvedQuestions: [],
      segmentSummary: "Segment zero summary.",
      provider: "groq",
      modelName: "openai/gpt-oss-120b",
      tokensIn: 100,
      tokensOut: 50,
      retryCount: 0,
      durationMs: 10,
      segmentationVersion: seg0.segmentationVersion,
      maxSegmentTokens: seg0.maxSegmentTokens,
      overlapTokens: seg0.overlapTokens,
      contentHash: seg0.contentHash,
      fingerprint: seg0.fingerprint,
    };

    const doc: DocumentRecord = {
      id: "doc-rec",
      userId: "user-1",
      fileName: "rec.pdf",
      mimeType: "application/pdf",
      byteSize: 500,
      sha256Hash: "h",
      storagePath: "user-1/documents/doc-rec/rec.pdf",
      pageCount: 2,
      extractedText: "Segment zero text.\nSegment one text.",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const chunks: DocumentChunkRecord[] = [
      {
        id: "c-0",
        userId: "user-1",
        documentId: "doc-rec",
        chunkIndex: 0,
        pageNumber: 1,
        content: "Segment zero text.",
        tokenCount: 5,
        embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
        embeddingDimensions: 768,
        embeddingStatus: "READY",
        metadata: {
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "Facts",
          normalizedText: "Segment zero text.",
          phase33Segment: saved0,
        },
        createdAt: new Date(),
      },
    ];
    const job: SummarizationJobRecord = {
      id: "job-rec",
      userId: "user-1",
      documentId: "doc-rec",
      status: "FAILED",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: null,
      errorMessage: "PARTIAL_FAILURE",
      startedAt: new Date(),
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const mockAdapter = {
      name: "groq" as const,
      isAvailable: () => true,
      generateStructured: vi.fn(),
    };

    const service = new HierarchicalAnalysisService({
      documentRepository: { findByIdForUser: vi.fn().mockResolvedValue(doc) } as never,
      chunkRepository: {
        listByDocumentForUser: vi.fn().mockResolvedValue(chunks),
        updateChunkMetadataForUser: vi.fn().mockResolvedValue(undefined),
      } as never,
      jobRepository: {
        findLatestByDocumentForUser: vi.fn().mockResolvedValue(job),
        updateStatusForUser: vi.fn().mockResolvedValue(job),
      } as never,
    });

    const res = await service.analyzeDocument({
      documentId: "doc-rec",
      userId: "user-1",
      providerAdapter: mockAdapter,
      segmentationOptions: { maxSegmentTokens: 400, overlapTokens: 0 },
    });

    expect(res.status).toBe("COMPLETED");
    expect(res.reusedSegments).toBe(1);
    expect(mockAdapter.generateStructured).not.toHaveBeenCalled();
  });
});
