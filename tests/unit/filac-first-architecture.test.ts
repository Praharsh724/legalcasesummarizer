import { describe, expect, it, vi } from "vitest";
import {
  deriveIndependentWorkflowStatuses,
  enqueueDocumentQaIndexing,
  getDocumentQaStatus,
} from "@/lib/jobs/durable-qa-runner";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
} from "@/lib/repositories/types";

function buildQaHarness(initialMeta: Record<string, unknown>, ownerId = "user-1") {
  const chunk: DocumentChunkRecord = {
    id: "chunk-0",
    documentId: "doc-ff",
    userId: ownerId,
    chunkIndex: 0,
    pageNumber: 1,
    content: "Legal judgment text.",
    tokenCount: 10,
    metadata: initialMeta,
    embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
    embeddingDimensions: 768,
    embeddingStatus: "PENDING",
    createdAt: new Date(),
  };

  const docRepo: DocumentRepository = {
    findByIdForUser: vi.fn(async (id, uid) =>
      id === "doc-ff" && uid === ownerId
        ? {
            id: "doc-ff",
            userId: ownerId,
            fileName: "ff.pdf",
            mimeType: "application/pdf",
            byteSize: 500,
            sha256Hash: "sha-ff",
            storagePath: `${ownerId}/documents/doc-ff/ff.pdf`,
            status: "COMPLETED",
            extractedText: "Legal judgment text.",
            pageCount: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          }
        : null
    ),
    findByHashForUser: vi.fn(async () => null),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
    create: vi.fn(),
    updateExtractionForUser: vi.fn(),
    deleteForUser: vi.fn(),
  };

  const jobRepo: SummarizationJobRepository = {
    findByIdForUser: vi.fn(async () => null),
    findLatestByDocumentForUser: vi.fn(async () => null),
    create: vi.fn(),
    updateStatusForUser: vi.fn(),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
  };

  const chunkRepo: DocumentChunkRepository = {
    createMany: vi.fn(async () => 0),
    updateChunkEmbedding: vi.fn(async () => {}),
    markChunkEmbeddingFailed: vi.fn(async () => {}),
    mergeChunkMetadataKeyForUser: vi.fn(async (p) => {
      chunk.metadata = {
        ...(chunk.metadata as Record<string, unknown>),
        [p.key]: p.value,
      };
    }),
    listByDocumentForUser: vi.fn(async () => [chunk]),
    listAllByDocumentForUser: vi.fn(async () => [chunk]),
    deleteByDocumentForUser: vi.fn(async () => 0),
    similaritySearch: vi.fn(async () => []),
  };

  return {
    chunk,
    deps: {
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
    },
  };
}

describe("FILAC-First Architecture — Independence, Priority & Durability", () => {
  it("1 & 2. keeps FILAC COMPLETED while Q&A is QUEUED or INDEXING", () => {
    const queuedState = deriveIndependentWorkflowStatuses({
      meta: {
        phase34FilacSummaries: [{ status: "COMPLETED" }],
        phase35QaState: { status: "QUEUED" },
      },
    });
    expect(queuedState).toEqual({ filacStatus: "COMPLETED", qaStatus: "QUEUED" });

    const indexingState = deriveIndependentWorkflowStatuses({
      meta: {
        phase34FilacSummaries: [{ status: "COMPLETED" }],
        phase35QaState: { status: "INDEXING" },
      },
    });
    expect(indexingState).toEqual({ filacStatus: "COMPLETED", qaStatus: "INDEXING" });
  });

  it("3. ensures Q&A failure never invalidates a completed FILAC summary", () => {
    const state = deriveIndependentWorkflowStatuses({
      meta: {
        phase34FilacSummaries: [{ status: "COMPLETED" }],
        phase35QaState: { status: "FAILED", errorMessage: "Embedding error" },
      },
    });
    expect(state.filacStatus).toBe("COMPLETED");
    expect(state.qaStatus).toBe("FAILED");
  });

  it("4. ensures FILAC failure never falsely marks Q&A READY", () => {
    const state = deriveIndependentWorkflowStatuses({
      meta: {
        phase33JobState: { status: "FAILED" },
      },
      jobStatus: "FAILED",
    });
    expect(state.filacStatus).toBe("FAILED");
    expect(state.qaStatus).toBe("PENDING");
  });

  it("5 & 6. restores both statuses after refresh/restart and deduplicates READY Q&A", async () => {
    const harness = buildQaHarness({
      phase34FilacSummaries: [{ status: "COMPLETED" }],
      phase35QaState: { status: "READY", errorMessage: null, updatedAt: new Date().toISOString() },
    });

    const snapshot = await getDocumentQaStatus({
      documentId: "doc-ff",
      userId: "user-1",
      deps: harness.deps,
    });
    expect(snapshot.filacStatus).toBe("COMPLETED");
    expect(snapshot.qaStatus).toBe("READY");

    const enqueueReady = await enqueueDocumentQaIndexing({
      documentId: "doc-ff",
      userId: "user-1",
      deps: harness.deps,
    });
    expect(enqueueReady.accepted).toBe(false);
    expect(enqueueReady.deduplicated).toBe(true);
    expect(enqueueReady.qaState.status).toBe("READY");
  });

  it("7 & 8. gives FILAC priority by keeping Q&A QUEUED while FILAC/analysis is PROCESSING", async () => {
    const harness = buildQaHarness({
      phase33JobState: { status: "PROCESSING" },
    });

    const res = await enqueueDocumentQaIndexing({
      documentId: "doc-ff",
      userId: "user-1",
      deps: harness.deps,
    });

    expect(res.accepted).toBe(true);
    expect(res.qaState.status).toBe("QUEUED");
    expect(harness.deps.chunkRepository.mergeChunkMetadataKeyForUser).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "phase35QaState",
        value: expect.objectContaining({ status: "QUEUED" }),
      })
    );
  });

  it("9 & 10. enforces cross-user ownership protection on Q&A status and indexing", async () => {
    const harness = buildQaHarness({}, "user-1");

    await expect(
      getDocumentQaStatus({
        documentId: "doc-ff",
        userId: "user-2",
        deps: harness.deps,
      })
    ).rejects.toMatchObject({ code: "DOCUMENT_NOT_FOUND", statusCode: 404 });

    await expect(
      enqueueDocumentQaIndexing({
        documentId: "doc-ff",
        userId: "user-2",
        deps: harness.deps,
      })
    ).rejects.toMatchObject({ code: "DOCUMENT_NOT_FOUND", statusCode: 404 });
  });
});
