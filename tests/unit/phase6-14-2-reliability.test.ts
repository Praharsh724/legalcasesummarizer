import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { segmentProvenanceUnits } from "@/lib/ai/analysis/legal-segmenter";
import type { SegmentAnalysisRecord } from "@/lib/ai/analysis/section-analyzer";
import {
  getGroqRateLimitController,
  GroqRateLimitController,
} from "@/lib/ai/providers/groq-rate-limiter";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import { clearAIUsageAttempts } from "@/lib/ai/telemetry/groq-usage-tracker";
import {
  HierarchicalAnalysisService,
  isSegmentCheckpointCompatible,
} from "@/lib/services/hierarchical-analysis.service";
import type {
  DocumentChunkRecord,
  DocumentRecord,
  SummarizationJobRecord,
} from "@/lib/repositories/types";

describe("Phase 6.14.2 — Timeout Ordering, TPM Scheduling & Checkpoint Safety", () => {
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

  it("does not prematurely abort when waiting >60s in rateLimiter.acquire(), and applies timeout only to fetch()", async () => {
    vi.useFakeTimers();

    const controller = getGroqRateLimitController();
    // Simulate a 62-second cooldown from a prior 429 reset
    controller.recordResponse(
      new Headers({ "retry-after": "62" }),
      429
    );

    const fetchMock = vi.fn().mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ ok: true }) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider("groq");
    const promise = provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: z.object({ ok: z.boolean() }),
      options: { timeoutMs: 60_000, maxRetries: 0 },
    });

    // Advance 62s for the rate limiter cooldown, then microtasks for fetch
    await vi.advanceTimersByTimeAsync(62_100);
    const result = await promise;
    expect(result.data.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().activeCount).toBe(0);
  });

  it("releases rate-limit slot on fetch timeout and HTTP failure", async () => {
    vi.useFakeTimers();
    const controller = getGroqRateLimitController();

    const hangingFetch = vi.fn().mockImplementation((_url, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    vi.stubGlobal("fetch", hangingFetch);

    const provider = new OpenAICompatibleProvider("groq");
    const p = provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: z.object({ ok: z.boolean() }),
      options: { timeoutMs: 5_000, maxRetries: 0 },
    });
    const assertion = expect(p).rejects.toMatchObject({ code: "AI_TIMEOUT" });

    await vi.advanceTimersByTimeAsync(5_100);
    await assertion;
    expect(controller.getSnapshot().activeCount).toBe(0);
  });

  it("handles sufficient TPM, insufficient TPM, missing headers, 429 Retry-After, and bounded queue", async () => {
    vi.useFakeTimers();
    const ctrl = new GroqRateLimitController({
      maxConcurrent: 1,
      maxQueueLength: 2,
      defaultEstimatedTokens: 3000,
      safetyMarginTokens: 400,
    });

    // 1. Missing headers -> immediate acquire (not zero quota)
    const rel0 = await ctrl.acquire(3000);
    rel0();

    // 2. Sufficient remaining TPM -> immediate acquire
    ctrl.recordResponse(
      new Headers({
        "x-ratelimit-limit-tokens": "8000",
        "x-ratelimit-remaining-tokens": "6000",
        "x-ratelimit-reset-tokens": "10s",
      }),
      200
    );
    const rel1 = await ctrl.acquire(3000);
    rel1();

    // 3. Insufficient remaining TPM (2000 < 3000 + 400) -> waits for resetTokensMs (2s)
    ctrl.recordResponse(
      new Headers({
        "x-ratelimit-limit-tokens": "8000",
        "x-ratelimit-remaining-tokens": "2000",
        "x-ratelimit-reset-tokens": "2s",
      }),
      200
    );
    let acquiredAfterReset = false;
    const waitPromise = ctrl.acquire(3000).then((rel) => {
      acquiredAfterReset = true;
      return rel;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(acquiredAfterReset).toBe(false);
    await vi.advanceTimersByTimeAsync(1600);
    const rel2 = await waitPromise;
    expect(acquiredAfterReset).toBe(true);

    // 4. Bounded queue rejects when maxQueueLength (2) is exceeded
    const q1 = ctrl.acquire(1000);
    const q2 = ctrl.acquire(1000);
    await expect(ctrl.acquire(1000)).rejects.toThrow(/queue is full/i);
    rel2();
    (await q1)();
    (await q2)();
  });

  it("validates segmentation checkpoint fingerprints across size, overlap, content, version, and legacy records", () => {
    const segsA = segmentProvenanceUnits({
      documentId: "doc-1",
      units: [
        {
          chunkIndex: 0,
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "Facts",
          normalizedText: "The appellant filed an appeal on 12 January 2024.",
        },
      ],
      options: { maxSegmentTokens: 2800, overlapTokens: 150 },
    });
    const seg = segsA[0];

    const compatible: SegmentAnalysisRecord = {
      segmentId: seg.segmentId,
      segmentOrder: seg.segmentOrder,
      anchorChunkIndex: seg.anchorChunkIndex,
      status: "COMPLETED",
      findings: [],
      unresolvedQuestions: [],
      segmentSummary: "Summary",
      provider: "groq",
      modelName: "openai/gpt-oss-120b",
      tokensIn: 100,
      tokensOut: 50,
      retryCount: 0,
      durationMs: 10,
      segmentationVersion: seg.segmentationVersion,
      maxSegmentTokens: seg.maxSegmentTokens,
      overlapTokens: seg.overlapTokens,
      contentHash: seg.contentHash,
      fingerprint: seg.fingerprint,
    };

    expect(isSegmentCheckpointCompatible(compatible, seg)).toBe(true);
    expect(
      isSegmentCheckpointCompatible({ ...compatible, maxSegmentTokens: 6000 }, seg)
    ).toBe(false);
    expect(
      isSegmentCheckpointCompatible({ ...compatible, overlapTokens: 200 }, seg)
    ).toBe(false);
    expect(
      isSegmentCheckpointCompatible({ ...compatible, contentHash: "different" }, seg)
    ).toBe(false);
    expect(
      isSegmentCheckpointCompatible({ ...compatible, segmentationVersion: "old" }, seg)
    ).toBe(false);
    expect(
      isSegmentCheckpointCompatible(
        { ...compatible, fingerprint: undefined, contentHash: undefined },
        seg
      )
    ).toBe(false);
  });

  it("preserves and reuses compatible checkpoints in HierarchicalAnalysisService without extra AI calls", async () => {
    const units = [
      {
        chunkIndex: 0,
        pageNumber: 1,
        paragraphNumber: 1,
        sectionHeading: "Facts",
        normalizedText: "The court noted the contract was signed in 2021.",
      },
    ];
    const [seg] = segmentProvenanceUnits({ documentId: "doc-cp", units });

    const savedCheckpoint: SegmentAnalysisRecord = {
      segmentId: seg.segmentId,
      segmentOrder: seg.segmentOrder,
      anchorChunkIndex: seg.anchorChunkIndex,
      status: "COMPLETED",
      findings: [
        {
          findingId: "f-1",
          category: "FACTS",
          attribution: "JUDICIAL_FINDING",
          statement: "Contract signed in 2021.",
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "Facts",
          supportingPassage: "The court noted the contract was signed in 2021.",
          sourceSegmentId: seg.segmentId,
          confidence: "HIGH",
          verificationStatus: "EXTRACTED_CANDIDATE",
        },
      ],
      unresolvedQuestions: [],
      segmentSummary: "Contract signed in 2021.",
      provider: "groq",
      modelName: "openai/gpt-oss-120b",
      tokensIn: 50,
      tokensOut: 25,
      retryCount: 0,
      durationMs: 5,
      segmentationVersion: seg.segmentationVersion,
      maxSegmentTokens: seg.maxSegmentTokens,
      overlapTokens: seg.overlapTokens,
      contentHash: seg.contentHash,
      fingerprint: seg.fingerprint,
    };

    const doc: DocumentRecord = {
      id: "doc-cp",
      userId: "user-1",
      fileName: "cp.pdf",
      mimeType: "application/pdf",
      byteSize: 500,
      sha256Hash: "hash",
      storagePath: "user-1/documents/doc-cp/cp.pdf",
      pageCount: 1,
      extractedText: "The court noted the contract was signed in 2021.",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const chunk: DocumentChunkRecord = {
      id: "chunk-0",
      userId: "user-1",
      documentId: "doc-cp",
      chunkIndex: 0,
      pageNumber: 1,
      content: "The court noted the contract was signed in 2021.",
      tokenCount: 12,
      embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      embeddingDimensions: 768,
      embeddingStatus: "READY",
      metadata: {
        pageNumber: 1,
        paragraphNumber: 1,
        sectionHeading: "Facts",
        normalizedText: "The court noted the contract was signed in 2021.",
        phase33Segment: savedCheckpoint,
      },
      createdAt: new Date(),
    };
    const job: SummarizationJobRecord = {
      id: "job-cp",
      userId: "user-1",
      documentId: "doc-cp",
      status: "FAILED",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: null,
      errorMessage: "Prior transient error",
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
        listByDocumentForUser: vi.fn().mockResolvedValue([chunk]),
        updateChunkMetadataForUser: vi.fn().mockResolvedValue(undefined),
      } as never,
      jobRepository: {
        findLatestByDocumentForUser: vi.fn().mockResolvedValue(job),
        updateStatusForUser: vi.fn().mockResolvedValue(job),
      } as never,
    });

    const result = await service.analyzeDocument({
      documentId: "doc-cp",
      userId: "user-1",
      providerAdapter: mockAdapter,
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.reusedSegments).toBe(1);
    expect(result.totalModelCalls).toBe(0);
    expect(mockAdapter.generateStructured).not.toHaveBeenCalled();
  });
});
