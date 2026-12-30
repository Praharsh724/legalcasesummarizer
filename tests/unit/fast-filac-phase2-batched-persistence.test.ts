import { describe, expect, it, vi } from "vitest";
import { getActiveEmbeddingModel } from "@/lib/ai/config/ai-config";
import type { EmbeddingProvider } from "@/lib/ai/embeddings/embedding-provider";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import type {
  DocumentChunkRecord,
  DocumentRepository,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import {
  computeEmbeddingContentHash,
  HybridIndexingService,
  normalizeTextForEmbedding,
} from "@/lib/services/hybrid-indexing.service";

const ACTIVE_MODEL = getActiveEmbeddingModel();

function makeUnitVec(seed = 1): number[] {
  const v = Array.from({ length: 768 }, () => 0);
  v[0] = seed;
  return v;
}

function createInMemoryPrismaMock(options?: {
  ownedChunkIds?: Set<string>;
  chunkToDoc?: Map<string, string>;
  chunkToUser?: Map<string, string>;
  roundTripDelayMs?: number;
}) {
  let executeRawCalls = 0;
  let transactionCalls = 0;
  const capturedSqlStrings: string[] = [];
  const capturedValues: unknown[][] = [];

  const runExecuteRaw = async (query: { strings?: readonly string[]; values?: unknown[] }) => {
    executeRawCalls += 1;
    if (options?.roundTripDelayMs && options.roundTripDelayMs > 0) {
      await new Promise((r) => setTimeout(r, options.roundTripDelayMs));
    }
    const sqlText = Array.isArray(query?.strings) ? query.strings.join("?") : String(query);
    capturedSqlStrings.push(sqlText);
    const vals = Array.isArray(query?.values) ? query.values : [];
    capturedValues.push(vals);

    if (!options?.ownedChunkIds) {
      // Count chunk tuples in VALUES if present, otherwise 1
      const tupleCount = (sqlText.match(/::uuid,\s*\?/g) || []).length;
      return Math.max(1, tupleCount);
    }

    // Extract userId and optional documentId from trailing params
    // For batch update: params per row = 4 (chunkId, vectorLiteral, model, dims), then userId, then optional docId
    const hasDocFilter = sqlText.includes("AND dc.document_id =");
    const docId = hasDocFilter ? String(vals[vals.length - 1]) : undefined;
    const userId = String(vals[hasDocFilter ? vals.length - 2 : vals.length - 1]);
    const rowParamCount = vals.length - (hasDocFilter ? 2 : 1);

    let affected = 0;
    for (let i = 0; i + 3 < rowParamCount; i += 4) {
      const chunkId = String(vals[i]);
      if (!options.ownedChunkIds.has(chunkId)) continue;
      if (options.chunkToUser && options.chunkToUser.get(chunkId) !== userId) continue;
      if (docId && options.chunkToDoc && options.chunkToDoc.get(chunkId) !== docId) continue;
      affected += 1;
    }
    return affected;
  };

  const prisma = {
    $executeRaw: vi.fn(runExecuteRaw),
    $transaction: vi.fn(async (fn: (tx: { $executeRaw: typeof runExecuteRaw }) => Promise<number>) => {
      transactionCalls += 1;
      return fn({ $executeRaw: runExecuteRaw });
    }),
  };

  return {
    prisma,
    getStats: () => ({
      executeRawCalls,
      transactionCalls,
      capturedSqlStrings,
      capturedValues,
    }),
  };
}

describe("Phase 2 — Batched Vector Persistence Optimization", () => {
  it("updates a single record and enforces user/document ownership in parameterized SQL", async () => {
    const owned = new Set(["chunk-1"]);
    const mock = createInMemoryPrismaMock({
      ownedChunkIds: owned,
      chunkToUser: new Map([["chunk-1", "user-1"]]),
      chunkToDoc: new Map([["chunk-1", "doc-1"]]),
    });
    const repo = new PrismaDocumentChunkRepository(mock.prisma as never);

    const res = await repo.updateChunkEmbeddingsBatchForUser({
      userId: "user-1",
      documentId: "doc-1",
      items: [
        {
          chunkId: "chunk-1",
          embedding: makeUnitVec(),
          embeddingModel: ACTIVE_MODEL,
          embeddingDimensions: 768,
        },
      ],
    });

    expect(res).toEqual({ updatedCount: 1, batchCount: 1, dedupedCount: 0 });
    const stats = mock.getStats();
    expect(stats.executeRawCalls).toBe(1);
    expect(stats.transactionCalls).toBe(1);
    expect(stats.capturedSqlStrings[0]).toContain("UPDATE public.document_chunks AS dc");
    expect(stats.capturedSqlStrings[0]).toContain("FROM (VALUES");
    expect(stats.capturedSqlStrings[0]).toContain("dc.user_id =");
    expect(stats.capturedSqlStrings[0]).toContain("EXISTS (");
    expect(stats.capturedSqlStrings[0]).toContain("AND dc.document_id =");
  });

  it("updates 50 and 500 records in bounded parameterized batches", async () => {
    for (const count of [50, 500]) {
      const mock = createInMemoryPrismaMock();
      const repo = new PrismaDocumentChunkRepository(mock.prisma as never);
      const items = Array.from({ length: count }, (_, i) => ({
        chunkId: `chunk-${i}`,
        embedding: makeUnitVec(1),
        embeddingModel: ACTIVE_MODEL,
        embeddingDimensions: 768,
      }));

      const res = await repo.updateChunkEmbeddingsBatchForUser({
        userId: "user-1",
        documentId: "doc-1",
        items,
        batchSize: count,
      });

      expect(res.batchCount).toBe(1);
      expect(res.dedupedCount).toBe(0);
      expect(mock.getStats().executeRawCalls).toBe(1);
    }
  });

  it("deduplicates duplicate chunk IDs safely (last entry wins)", async () => {
    const mock = createInMemoryPrismaMock({
      ownedChunkIds: new Set(["chunk-1", "chunk-2"]),
      chunkToUser: new Map([
        ["chunk-1", "user-1"],
        ["chunk-2", "user-1"],
      ]),
      chunkToDoc: new Map([
        ["chunk-1", "doc-1"],
        ["chunk-2", "doc-1"],
      ]),
    });
    const repo = new PrismaDocumentChunkRepository(mock.prisma as never);

    const res = await repo.updateChunkEmbeddingsBatchForUser({
      userId: "user-1",
      documentId: "doc-1",
      items: [
        { chunkId: "chunk-1", embedding: makeUnitVec(0.5), embeddingModel: ACTIVE_MODEL, embeddingDimensions: 768 },
        { chunkId: "chunk-2", embedding: makeUnitVec(1), embeddingModel: ACTIVE_MODEL, embeddingDimensions: 768 },
        { chunkId: "chunk-1", embedding: makeUnitVec(0.9), embeddingModel: ACTIVE_MODEL, embeddingDimensions: 768 },
      ],
    });

    expect(res).toEqual({ updatedCount: 2, batchCount: 1, dedupedCount: 1 });
    expect(mock.getStats().executeRawCalls).toBe(1);
  });

  it("rejects invalid dimensions, non-finite values, and missing chunk IDs before SQL execution", async () => {
    const mock = createInMemoryPrismaMock();
    const repo = new PrismaDocumentChunkRepository(mock.prisma as never);

    await expect(
      repo.updateChunkEmbeddingsBatchForUser({
        userId: "user-1",
        items: [
          {
            chunkId: "chunk-bad-dim",
            embedding: Array.from({ length: 767 }, () => 0),
            embeddingModel: ACTIVE_MODEL,
            embeddingDimensions: 768,
          },
        ],
      })
    ).rejects.toThrow("Embedding dimension mismatch");

    await expect(
      repo.updateChunkEmbeddingsBatchForUser({
        userId: "user-1",
        items: [
          {
            chunkId: "chunk-nan",
            embedding: [Number.NaN, ...Array.from({ length: 767 }, () => 0)],
            embeddingModel: ACTIVE_MODEL,
            embeddingDimensions: 768,
          },
        ],
      })
    ).rejects.toThrow("Non-finite embedding value");

    await expect(
      repo.updateChunkEmbeddingsBatchForUser({
        userId: "user-1",
        items: [
          {
            chunkId: "   ",
            embedding: makeUnitVec(),
            embeddingModel: ACTIVE_MODEL,
            embeddingDimensions: 768,
          },
        ],
      })
    ).rejects.toThrow("Invalid chunkId");

    expect(mock.getStats().executeRawCalls).toBe(0);
  });

  it("enforces cross-user and cross-document ownership rejection", async () => {
    const mock = createInMemoryPrismaMock({
      ownedChunkIds: new Set(["chunk-owned", "chunk-other-user", "chunk-other-doc"]),
      chunkToUser: new Map([
        ["chunk-owned", "user-1"],
        ["chunk-other-user", "user-2"],
        ["chunk-other-doc", "user-1"],
      ]),
      chunkToDoc: new Map([
        ["chunk-owned", "doc-1"],
        ["chunk-other-user", "doc-1"],
        ["chunk-other-doc", "doc-2"],
      ]),
    });
    const repo = new PrismaDocumentChunkRepository(mock.prisma as never);

    const res = await repo.updateChunkEmbeddingsBatchForUser({
      userId: "user-1",
      documentId: "doc-1",
      items: [
        { chunkId: "chunk-owned", embedding: makeUnitVec(), embeddingModel: ACTIVE_MODEL, embeddingDimensions: 768 },
        { chunkId: "chunk-other-user", embedding: makeUnitVec(), embeddingModel: ACTIVE_MODEL, embeddingDimensions: 768 },
        { chunkId: "chunk-other-doc", embedding: makeUnitVec(), embeddingModel: ACTIVE_MODEL, embeddingDimensions: 768 },
        { chunkId: "chunk-missing", embedding: makeUnitVec(), embeddingModel: ACTIVE_MODEL, embeddingDimensions: 768 },
      ],
    });

    expect(res.updatedCount).toBe(1);
    expect(res.batchCount).toBe(1);
  });

  it("uses batched persistence in HybridIndexingService for both collections and preserves completed progress on batch failure", async () => {
    const chunks: DocumentChunkRecord[] = [
      {
        id: "ev-1",
        documentId: "doc-1",
        userId: "user-1",
        chunkIndex: 0,
        pageNumber: 1,
        content: "Evidence passage one.",
        tokenCount: 5,
        metadata: { collectionType: "ORIGINAL_EVIDENCE" },
        embeddingModel: ACTIVE_MODEL,
        embeddingDimensions: 768,
        embeddingStatus: "PENDING",
        createdAt: new Date(),
      },
      {
        id: "ev-2",
        documentId: "doc-1",
        userId: "user-1",
        chunkIndex: 1,
        pageNumber: 2,
        content: "Evidence passage two.",
        tokenCount: 5,
        metadata: { collectionType: "ORIGINAL_EVIDENCE" },
        embeddingModel: ACTIVE_MODEL,
        embeddingDimensions: 768,
        embeddingStatus: "PENDING",
        createdAt: new Date(),
      },
    ];

    const filacContent = normalizeTextForEmbedding("[FILAC:FACTS] Facts summary.");
    chunks.push({
      id: "filac-0",
      documentId: "doc-1",
      userId: "user-1",
      chunkIndex: 100_000,
      pageNumber: 1,
      content: filacContent,
      tokenCount: 5,
      metadata: {
        collectionType: "FILAC_KNOWLEDGE",
        filacSection: "FACTS",
        contentHash: computeEmbeddingContentHash({
          normalizedText: filacContent,
          embeddingModel: ACTIVE_MODEL,
          embeddingDimensions: 768,
        }),
        indexVersion: "3.5.0",
      },
      embeddingModel: ACTIVE_MODEL,
      embeddingDimensions: 768,
      embeddingStatus: "PENDING",
      createdAt: new Date(),
    });

    const updateChunkEmbedding = vi.fn(async () => {});
    const markChunkEmbeddingFailed = vi.fn(async () => {});
    let batchCalls = 0;
    const updateChunkEmbeddingsBatchForUser = vi.fn(async (p) => {
      batchCalls += 1;
      // Fail batch 2 on both attempts to test partial progress preservation
      if (batchCalls >= 2) {
        throw new Error("Simulated transient DB failure");
      }
      return {
        updatedCount: p.items.length,
        batchCount: 1,
        dedupedCount: 0,
      };
    });

    const docRepo: DocumentRepository = {
      findByIdForUser: vi.fn(async () => ({
        id: "doc-1",
        userId: "user-1",
        fileName: "test.pdf",
        mimeType: "application/pdf",
        byteSize: 100,
        sha256Hash: "abc123",
        storagePath: "user-1/documents/doc-1/test.pdf",
        status: "COMPLETED",
        extractedText: "Extracted judgment text.",
        pageCount: 2,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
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
      listByUser: vi.fn(),
    };

    const chunkRepo = {
      createMany: vi.fn(async () => 0),
      updateChunkEmbedding,
      updateChunkEmbeddingsBatchForUser,
      markChunkEmbeddingFailed,
      updateChunkMetadataForUser: vi.fn(async () => {}),
      listByDocumentForUser: vi.fn(async () => chunks),
      listAllByDocumentForUser: vi.fn(async () => chunks),
      deleteByDocumentForUser: vi.fn(async () => 0),
      similaritySearch: vi.fn(async () => []),
    };

    const providerAdapter = {
      name: "groq",
      embedTexts: vi.fn(async (texts: string[]) => ({
        embeddings: texts.map(() => makeUnitVec()),
        provider: "groq",
        modelName: ACTIVE_MODEL,
        dimensions: 768,
      })),
    };

    // Provide minimal phase33/phase34 anchor metadata
    chunks[0]!.metadata = {
      collectionType: "ORIGINAL_EVIDENCE",
      phase33Consolidated: { findings: [] },
      phase34FilacSummaries: [
        {
          summaryId: "sum-1",
          jobId: "job-1",
          version: 1,
          schemaVersion: "3.4.0",
          status: "COMPLETED",
          caseMetadata: {
            caseTitle: "T",
            courtName: "C",
            caseNumber: "1",
            judgmentDate: "2026-01-01",
            judges: ["J"],
            parties: { petitioner: "A", respondent: "B" },
            documentId: "doc-1",
            summaryVersion: "1",
            generatedAt: new Date().toISOString(),
            sourceDocumentReference: "test.pdf",
          },
          facts: { key: "FACTS", title: "Facts", summaryText: "Facts summary.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
          issues: { key: "ISSUES", title: "Issues", summaryText: "Issues summary.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
          law: { key: "LAW", title: "Law", summaryText: "Law summary.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
          application: { key: "APPLICATION", title: "Application", summaryText: "Application summary.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
          conclusion: { key: "CONCLUSION", title: "Conclusion", summaryText: "Conclusion summary.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
          overallValidationStatus: "VERIFIED",
          unresolvedContradictions: [],
          generationMetrics: {
            modelName: "openai/gpt-oss-120b",
            provider: "groq",
            modelCalls: 5,
            tokensIn: 100,
            tokensOut: 50,
            durationMs: 100,
            retryCount: 0,
          },
        },
      ],
    };

    const service = new HybridIndexingService({
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
    });

    const result = await service.indexDocument({
      documentId: "doc-1",
      userId: "user-1",
      batchSize: 2,
      providerAdapter: providerAdapter as never,
    });

    // Batch 1 (2 chunks) succeeded, subsequent batch failed and marked remaining chunks FAILED
    expect(updateChunkEmbedding).not.toHaveBeenCalled();
    expect(updateChunkEmbeddingsBatchForUser).toHaveBeenCalled();
    expect(result.embeddedCount).toBe(2);
    expect(result.failedCount).toBeGreaterThan(0);
    expect(result.status).toBe("PARTIAL_FAILURE");
  });

  it("benchmarks sequential vs batched persistence across 50, 100, 250, and 500 records", async () => {
    const sizes = [50, 100, 250, 500];
    const results: Array<{
      size: number;
      seqRoundTrips: number;
      seqMs: number;
      batchRoundTrips: number;
      batchMs: number;
      reductionPct: number;
    }> = [];

    for (const size of sizes) {
      const items = Array.from({ length: size }, (_, i) => ({
        chunkId: `chunk-${i}`,
        embedding: makeUnitVec(),
        embeddingModel: ACTIVE_MODEL,
        embeddingDimensions: 768,
      }));

      // Sequential baseline (1ms simulated pooler RTT per query)
      const seqMock = createInMemoryPrismaMock({ roundTripDelayMs: 1 });
      const seqRepo = new PrismaDocumentChunkRepository(seqMock.prisma as never);
      const t0 = performance.now();
      for (const item of items) {
        await seqRepo.updateChunkEmbedding({
          chunkId: item.chunkId,
          userId: "user-1",
          embedding: item.embedding,
          embeddingModel: item.embeddingModel,
          embeddingDimensions: item.embeddingDimensions,
        });
      }
      const seqMs = Math.round((performance.now() - t0) * 100) / 100;
      const seqRoundTrips = seqMock.getStats().executeRawCalls;

      // Batched implementation (1ms simulated pooler RTT per batch query)
      const batchMock = createInMemoryPrismaMock({ roundTripDelayMs: 1 });
      const batchRepo = new PrismaDocumentChunkRepository(batchMock.prisma as never);
      const t1 = performance.now();
      await batchRepo.updateChunkEmbeddingsBatchForUser({
        userId: "user-1",
        documentId: "doc-1",
        items,
        batchSize: 500,
      });
      const batchMs = Math.round((performance.now() - t1) * 100) / 100;
      const batchRoundTrips = batchMock.getStats().executeRawCalls;

      results.push({
        size,
        seqRoundTrips,
        seqMs,
        batchRoundTrips,
        batchMs,
        reductionPct: Math.round(((seqRoundTrips - batchRoundTrips) / seqRoundTrips) * 10000) / 100,
      });

      expect(seqRoundTrips).toBe(size);
      expect(batchRoundTrips).toBe(1);
      expect(batchMs).toBeLessThan(seqMs);
    }

    console.info("PHASE_2_BATCH_BENCHMARK:", JSON.stringify(results));
    expect(results.length).toBe(4);
  }, 30000);
});
