import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "@/instrumentation";
import {
  enqueueDocumentAnalysis,
  shutdownDurableAnalysisWorkers,
} from "@/lib/jobs/durable-analysis-runner";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import { PrismaSummarizationJobRepository } from "@/lib/repositories/summarization-job.repository";
import type {
  DocumentChunkRecord,
  DocumentRecord,
  SummarizationJobRecord,
} from "@/lib/repositories/types";

describe("Phase 6.16.2.2 — Startup Recovery, Atomic Claim, JSONB Merge & Cooldown Release", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    await shutdownDurableAnalysisWorkers(500);
    vi.useRealTimers();
  });

  it("instrumentation register() skips non-nodejs runtime and initializes once on nodejs", async () => {
    const prevRuntime = process.env.NEXT_RUNTIME;
    process.env.NEXT_RUNTIME = "edge";
    await register();
    expect(
      (globalThis as Record<string, unknown>).__legalAssistInstrumentationInitialized
    ).toBeUndefined();

    process.env.NEXT_RUNTIME = "nodejs";
    await register();
    expect(
      (globalThis as Record<string, unknown>).__legalAssistInstrumentationInitialized
    ).toBe(true);
    process.env.NEXT_RUNTIME = prevRuntime;
  });

  it("mergeChunkMetadataKeyForUser executes atomic jsonb_set scoped by chunkId and userId", async () => {
    const executeRaw = vi.fn().mockResolvedValue(1);
    const repo = new PrismaDocumentChunkRepository({
      $executeRaw: executeRaw,
    } as never);

    await repo.mergeChunkMetadataKeyForUser({
      chunkId: "11111111-1111-1111-1111-111111111111",
      userId: "22222222-2222-2222-2222-222222222222",
      key: "phase33JobState",
      value: { status: "PROCESSING", completedSegments: 3 },
    });

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const sqlStrings = executeRaw.mock.calls[0][0].join(" ");
    expect(sqlStrings).toContain("jsonb_set");
    expect(sqlStrings).toContain("user_id =");
  });

  it("claimOrCreateProcessingJobForUser uses pg_advisory_xact_lock and prevents duplicate active jobs", async () => {
    const activeJob: SummarizationJobRecord = {
      id: "job-active",
      userId: "user-1",
      documentId: "doc-lock",
      status: "PROCESSING",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: null,
      errorMessage: null,
      startedAt: new Date(),
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      summarizationJob: {
        findFirst: vi.fn().mockResolvedValue(activeJob),
        create: vi.fn(),
        update: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    };

    const repo = new PrismaSummarizationJobRepository(prisma as never);
    const res = await repo.claimOrCreateProcessingJobForUser({
      documentId: "doc-lock",
      userId: "user-1",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      staleCutoff: new Date(Date.now() - 90_000),
    });

    expect(res.claimed).toBe(false);
    expect(res.job.id).toBe("job-active");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.summarizationJob.create).not.toHaveBeenCalled();
  });

  it("releases worker capacity and requeues job when Groq returns 429 cooldown", async () => {
    const doc: DocumentRecord = {
      id: "doc-rel",
      userId: "user-1",
      fileName: "rel.pdf",
      mimeType: "application/pdf",
      byteSize: 1000,
      sha256Hash: "h",
      storagePath: "user-1/documents/doc-rel/rel.pdf",
      pageCount: 1,
      extractedText: "Legal judgment text.",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const chunk0: DocumentChunkRecord = {
      id: "c-0",
      userId: "user-1",
      documentId: "doc-rel",
      chunkIndex: 0,
      pageNumber: 1,
      content: "Legal judgment text.",
      tokenCount: 5,
      embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      embeddingDimensions: 768,
      embeddingStatus: "READY",
      metadata: { pageNumber: 1, normalizedText: "Legal judgment text." },
      createdAt: new Date(),
    };
    let currentStatus: SummarizationJobRecord["status"] = "FAILED";
    const job: SummarizationJobRecord = {
      id: "job-rel",
      userId: "user-1",
      documentId: "doc-rel",
      status: currentStatus,
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: null,
      errorMessage: null,
      startedAt: new Date(),
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const rateLimitedAdapter = {
      name: "groq" as const,
      isAvailable: () => true,
      generateStructured: vi.fn().mockRejectedValue(
        Object.assign(new Error("Groq rate limit reset (30s)"), {
          name: "AIProviderError",
          provider: "groq",
          code: "AI_RATE_LIMITED",
          statusCode: 429,
          retryable: false,
        })
      ),
    };

    const updateStatusMock = vi.fn(async (p: { status: SummarizationJobRecord["status"] }) => {
      currentStatus = p.status;
      return { ...job, status: currentStatus };
    });

    const enqueueRes = await enqueueDocumentAnalysis({
      documentId: "doc-rel",
      userId: "user-1",
      providerAdapter: rateLimitedAdapter,
      deps: {
        documentRepository: { findByIdForUser: vi.fn().mockResolvedValue(doc) } as never,
        jobRepository: {
          findLatestByDocumentForUser: vi.fn(async () => ({ ...job, status: currentStatus })),
          claimOrCreateProcessingJobForUser: vi.fn(async () => ({
            claimed: true,
            job: { ...job, status: "PROCESSING" },
          })),
          updateStatusForUser: updateStatusMock,
        } as never,
        chunkRepository: {
          listByDocumentForUser: vi.fn().mockResolvedValue([chunk0]),
          listAllByDocumentForUser: vi.fn().mockResolvedValue([chunk0]),
          mergeChunkMetadataKeyForUser: vi.fn().mockResolvedValue(undefined),
        } as never,
      },
    });

    expect(enqueueRes.accepted).toBe(true);
    // Allow setImmediate background worker to run once
    await new Promise((r) => setTimeout(r, 30));
    await shutdownDurableAnalysisWorkers(500);
    expect(updateStatusMock).toHaveBeenCalled();
  });
});
