import { describe, expect, it, vi } from "vitest";
import { getActiveEmbeddingModel } from "@/lib/ai/config/ai-config";
import type { EmbeddingProvider } from "@/lib/ai/embeddings/embedding-provider";
import {
  computeEmbeddingContentHash,
  HybridIndexingService,
  normalizeTextForEmbedding,
} from "@/lib/services/hybrid-indexing.service";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
} from "@/lib/repositories/types";

const ACTIVE_MODEL = getActiveEmbeddingModel();

function makeUnitVec(): number[] {
  const v = Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0));
  return v;
}

function makeBaseChunk(overrides: Partial<DocumentChunkRecord> = {}): DocumentChunkRecord {
  const content = "The Court held that damages are capped at USD 75,000.";
  const contentHash = computeEmbeddingContentHash({
    normalizedText: normalizeTextForEmbedding(content),
    embeddingModel: ACTIVE_MODEL,
    embeddingDimensions: 768,
  });

  return {
    id: "chunk-0",
    documentId: "doc-1",
    userId: "user-1",
    chunkIndex: 0,
    pageNumber: 1,
    content,
    tokenCount: 15,
    metadata: {
      collectionType: "ORIGINAL_EVIDENCE",
      contentHash,
      indexVersion: "3.5.0",
    },
    embeddingModel: ACTIVE_MODEL,
    embeddingDimensions: 768,
    embeddingStatus: "READY",
    createdAt: new Date(),
    ...overrides,
  };
}

function makeFilacPayload() {
  const makeSection = (key: "FACTS" | "ISSUES" | "LAW" | "APPLICATION" | "CONCLUSION") => ({
    key,
    title: key,
    summaryText: `${key} summary text for testing.`,
    claims: [
      {
        claimId: `c-${key}`,
        statement: `${key} claim statement.`,
        category: "JUDICIAL_FINDINGS" as const,
        attribution: "JUDICIAL_FINDING" as const,
        confidence: "HIGH" as const,
        validationStatus: "VERIFIED" as const,
        evidenceReferences: [
          {
            findingId: `f-${key}`,
            documentId: "doc-1",
            segmentId: "seg-1",
            pageNumber: 1,
            paragraphNumber: 1,
            sourcePassage: "The Court held that damages are capped.",
            attribution: "JUDICIAL_FINDING" as const,
            verificationStatus: "VERIFIED_SOURCE" as const,
          },
        ],
      },
    ],
    validationStatus: "VERIFIED" as const,
    missingEvidenceNotes: [],
  });

  return {
    summaryId: "sum-1",
    jobId: "job-1",
    version: 1,
    schemaVersion: "3.4.0",
    status: "COMPLETED" as const,
    caseMetadata: {
      caseTitle: "Test Case",
      courtName: "High Court",
      caseNumber: "1/2026",
      judgmentDate: "2026-01-01",
      judges: ["Justice A"],
      parties: { petitioner: "A", respondent: "B" },
      documentId: "doc-1",
      summaryVersion: "1",
      generatedAt: new Date().toISOString(),
      sourceDocumentReference: "test.pdf",
    },
    facts: makeSection("FACTS"),
    issues: makeSection("ISSUES"),
    law: makeSection("LAW"),
    application: makeSection("APPLICATION"),
    conclusion: makeSection("CONCLUSION"),
    overallValidationStatus: "VERIFIED" as const,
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
  };
}

function buildHarness(initialChunk: DocumentChunkRecord) {
  const filac = makeFilacPayload();
  const store: DocumentChunkRecord[] = [
    {
      ...initialChunk,
      metadata: {
        ...(initialChunk.metadata as Record<string, unknown>),
        phase33Consolidated: { findings: [] },
        phase34FilacSummaries: [filac],
      },
    },
  ];

  // Pre-seed all 5 FILAC_KNOWLEDGE chunks as already READY so tests isolate chunk-0 behavior
  const sections = ["FACTS", "ISSUES", "LAW", "APPLICATION", "CONCLUSION"] as const;
  sections.forEach((sec, idx) => {
    const content = normalizeTextForEmbedding(`[FILAC:${sec}] ${filac[sec.toLowerCase() as "facts"].summaryText} - [JUDICIAL_FINDING | VERIFIED | p.1 para.1] ${sec} claim statement.`);
    store.push(
      makeBaseChunk({
        id: `filac-${idx}`,
        chunkIndex: 100_000 + idx,
        content,
        metadata: {
          collectionType: "FILAC_KNOWLEDGE",
          filacSection: sec,
          contentHash: computeEmbeddingContentHash({
            normalizedText: content,
            embeddingModel: ACTIVE_MODEL,
            embeddingDimensions: 768,
          }),
          indexVersion: "3.5.0",
        },
      })
    );
  });

  const updateChunkMetadataForUser = vi.fn(
    async (params: { chunkId: string; metadata: Record<string, unknown> }) => {
      const target = store.find((c) => c.id === params.chunkId);
      if (target) target.metadata = params.metadata;
    }
  );
  const updateChunkEmbedding = vi.fn(async () => {});
  const embedTexts = vi.fn(async (texts: string[]) => ({
    embeddings: texts.map(() => makeUnitVec()),
    provider: "groq" as const,
    modelName: ACTIVE_MODEL,
    dimensions: 768,
    durationMs: 5,
  }));

  const service = new HybridIndexingService({
    documentRepository: {
      findByIdForUser: async () => ({
        id: "doc-1",
        userId: "user-1",
        fileName: "test.pdf",
        extractedText: "The Court held that damages are capped at USD 75,000.",
      }),
    } as unknown as DocumentRepository,
    jobRepository: {
      create: async () => ({ id: "job-1" }),
      updateStatusForUser: async () => ({ id: "job-1" }),
      findLatestByDocumentForUser: async () => null,
    } as unknown as SummarizationJobRepository,
    chunkRepository: {
      listByDocumentForUser: async () => store,
      createMany: async () => 0,
      updateChunkMetadataForUser,
      updateChunkEmbedding,
      markChunkEmbeddingFailed: async () => {},
    } as unknown as DocumentChunkRepository,
  });

  return {
    service,
    store,
    updateChunkMetadataForUser,
    updateChunkEmbedding,
    embedTexts,
  };
}

describe("Phase 4.2 — HybridIndexingService Reuse Branch", () => {
  it("backfills missing collectionType on a valid READY chunk without regenerating its embedding", async () => {
    const base = makeBaseChunk();
    const meta = { ...(base.metadata as Record<string, unknown>) };
    delete meta.collectionType;
    const h = buildHarness(makeBaseChunk({ metadata: meta }));

    const res = await h.service.indexDocument({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: {
        name: "groq",
        isAvailable: () => true,
        generateStructured: vi.fn(),
        embedTexts: h.embedTexts,
      },
    });

    expect(res.embeddedCount).toBe(0);
    expect(res.reusedCount).toBe(6);
    expect(h.embedTexts).not.toHaveBeenCalled();
    expect(h.updateChunkEmbedding).not.toHaveBeenCalled();
    expect(
      (h.store[0]!.metadata as Record<string, unknown>).collectionType
    ).toBe("ORIGINAL_EVIDENCE");
  });

  it("reuses valid READY chunk with valid collectionType without metadata write or re-embedding", async () => {
    const h = buildHarness(makeBaseChunk());
    const res = await h.service.indexDocument({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: {
        name: "groq",
        isAvailable: () => true,
        generateStructured: vi.fn(),
        embedTexts: h.embedTexts,
      },
    });

    expect(res.embeddedCount).toBe(0);
    expect(res.reusedCount).toBe(6);
    expect(h.embedTexts).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid contentHash", (c: DocumentChunkRecord) => ({ ...c, metadata: { ...(c.metadata as Record<string, unknown>), contentHash: "stale-hash" } })],
    ["incorrect embeddingModel", (c: DocumentChunkRecord) => ({ ...c, embeddingModel: "gemini-embedding-001" })],
    ["incorrect embeddingDimensions", (c: DocumentChunkRecord) => ({ ...c, embeddingDimensions: 256 })],
    ["PENDING status (missing vector)", (c: DocumentChunkRecord) => ({ ...c, embeddingStatus: "PENDING" as const })],
    ["FAILED embedding status", (c: DocumentChunkRecord) => ({ ...c, embeddingStatus: "FAILED" as const })],
  ])("re-embeds when chunk has %s", async (_label, mutate) => {
    const h = buildHarness(mutate(makeBaseChunk()));
    const res = await h.service.indexDocument({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: {
        name: "groq",
        isAvailable: () => true,
        generateStructured: vi.fn(),
        embedTexts: h.embedTexts,
      },
    });

    expect(res.embeddedCount).toBe(1);
    expect(h.embedTexts).toHaveBeenCalledTimes(1);
    expect(h.updateChunkEmbedding).toHaveBeenCalledTimes(1);
  });
});
