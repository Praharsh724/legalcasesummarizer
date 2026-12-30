import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  analyzeLegalQueryIntent,
  retrieveHybridLegalContext,
} from "@/lib/ai/retrieval/hybrid-retrieval.service";
import { HybridIndexingService } from "@/lib/services/hybrid-indexing.service";
import {
  HybridQaService,
  validateAndBuildHybridCitations,
} from "@/lib/services/hybrid-qa.service";
import {
  handleDocumentRagQueryById,
  handleGetDocumentIndexStatusById,
  handleGetDocumentRagQueryById,
  handleIndexDocumentById,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { AuthenticationError } from "@/lib/auth/supabase-auth";
import { UsageService } from "@/lib/services/usage.service";
import type { AIProviderAdapter } from "@/lib/ai/types";
import type { FilacSummaryPayload } from "@/lib/ai/schemas/filac-summary.schema";
import type { ConsolidatedAnalysisResult } from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type {
  CreateDocumentChunkInput,
  CreateDocumentInput,
  CreateSummarizationJobInput,
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRecord,
  DocumentRepository,
  SimilarChunkMatch,
  SummarizationJobRecord,
  SummarizationJobRepository,
  UsageEventRecord,
  UsageEventRepository,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";
import type { DocumentStorageAdapter } from "@/lib/storage/types";

function unitVec(seed = 1): number[] {
  const vec = new Array(768).fill(0);
  vec[0] = seed;
  vec[1] = 0.5;
  return vec;
}

function makeSampleConsolidated(docId = "doc-r-1"): ConsolidatedAnalysisResult {
  return {
    documentId: docId,
    analysisVersion: "3.3.0",
    consolidatedAt: new Date().toISOString(),
    findings: [
      {
        findingId: "cf-1",
        category: "FACTS",
        attribution: "PROCEDURAL_RECORD",
        statement: "Suit filed on 10 Jan 2022 for specific performance.",
        confidence: "HIGH",
        verificationStatus: "EXTRACTED_CANDIDATE",
        chronologyOrder: 0,
        sourceLocations: [
          {
            pageNumber: 1,
            paragraphNumber: 1,
            sectionHeading: "FACTS",
            sourceSegmentId: `${docId}:seg:0`,
            supportingPassage: "Suit filed on 10 Jan 2022.",
          },
        ],
        relatedFindingIds: [],
        mergedFromCount: 1,
      },
    ],
    conflicts: [],
    missingEvidence: [],
    unresolvedQuestions: [],
    stats: {
      totalRawFindings: 1,
      consolidatedFindingCount: 1,
      duplicateMergedCount: 0,
      conflictCount: 0,
      missingEvidenceCount: 0,
      provenanceCoverageRatio: 1,
    },
  };
}

function makeSampleFilac(docId = "doc-r-1"): FilacSummaryPayload {
  const emptySec = (key: "FACTS" | "ISSUES" | "LAW" | "APPLICATION" | "CONCLUSION", text: string) => ({
    key,
    title: key.charAt(0) + key.slice(1).toLowerCase(),
    summaryText: text,
    claims: [
      {
        claimId: `${key}-1`,
        statement: text,
        category: "FACTS" as const,
        attribution: "JUDICIAL_FINDING" as const,
        confidence: "HIGH" as const,
        validationStatus: "VERIFIED" as const,
        evidenceReferences: [
          {
            findingId: "cf-1",
            documentId: docId,
            segmentId: `${docId}:seg:0`,
            pageNumber: 1,
            paragraphNumber: 1,
            sourcePassage: text,
            attribution: "JUDICIAL_FINDING" as const,
            verificationStatus: "EXTRACTED_CANDIDATE" as const,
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
    status: "COMPLETED",
    caseMetadata: {
      caseTitle: "Alpha v. Beta",
      courtName: "Supreme Court",
      caseNumber: "CA 10/2024",
      judgmentDate: "2024-05-01",
      judges: ["Justice A"],
      parties: { petitioner: "Alpha", respondent: "Beta" },
      documentId: docId,
      summaryVersion: "3.4.0-v1",
      generatedAt: new Date().toISOString(),
      sourceDocumentReference: "appeal.pdf",
    },
    facts: emptySec("FACTS", "Suit filed on 10 Jan 2022 for specific performance."),
    issues: emptySec("ISSUES", "Whether suit is within limitation under Article 54."),
    law: emptySec("LAW", "Article 54 of the Limitation Act, 1963."),
    application: emptySec("APPLICATION", "Refusal occurred in 2020; suit in 2022 is timely."),
    conclusion: emptySec("CONCLUSION", "Appeal allowed with costs."),
    overallValidationStatus: "VERIFIED",
    unresolvedContradictions: [],
    generationMetrics: {
      modelName: "gemini-3.5-flash-lite",
      provider: "gemini",
      modelCalls: 5,
      tokensIn: 500,
      tokensOut: 200,
      durationMs: 100,
      retryCount: 0,
    },
  };
}

function createHybridHarness(activeAuthId = "auth-user-1") {
  const users = new Map<string, UserRecord>();
  const docs = new Map<string, DocumentRecord>();
  const jobs = new Map<string, SummarizationJobRecord>();
  const chunks = new Map<string, DocumentChunkRecord[]>();
  const usageEvents: UsageEventRecord[] = [];

  users.set("user-1", {
    id: "user-1",
    supabaseAuthId: "auth-user-1",
    firebaseUid: null,
    email: "u1@example.com",
    displayName: "User 1",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  users.set("user-2", {
    id: "user-2",
    supabaseAuthId: "auth-user-2",
    firebaseUid: null,
    email: "u2@example.com",
    displayName: "User 2",
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const userRepository: UserRepository = {
    async findById(id) {
      return users.get(id) ?? null;
    },
    async findBySupabaseAuthId(authId) {
      return Array.from(users.values()).find((u) => u.supabaseAuthId === authId) ?? null;
    },
    async upsertBySupabaseAuthId(input) {
      return (await this.findBySupabaseAuthId(input.supabaseAuthId)) ?? users.get("user-1")!;
    },
  };

  const documentRepository: DocumentRepository = {
    async findByIdForUser(id, userId) {
      const d = docs.get(id);
      return d && d.userId === userId ? d : null;
    },
    async findByHashForUser() {
      return null;
    },
    async listByUser() {
      return { items: [], nextCursor: null };
    },
    async create(input: CreateDocumentInput) {
      const now = new Date();
      const rec: DocumentRecord = {
        id: input.id ?? `doc-${docs.size + 1}`,
        userId: input.userId,
        fileName: input.fileName,
        mimeType: input.mimeType,
        byteSize: input.byteSize,
        sha256Hash: input.sha256Hash,
        storagePath: input.storagePath,
        pageCount: input.pageCount ?? null,
        extractedText: input.extractedText ?? null,
        createdAt: now,
        updatedAt: now,
      };
      docs.set(rec.id, rec);
      return rec;
    },
    async updateExtractionForUser() {
      return null;
    },
    async deleteForUser() {
      return false;
    },
  };

  const jobRepository: SummarizationJobRepository = {
    async findByIdForUser(id, userId) {
      const j = jobs.get(id);
      return j && j.userId === userId ? j : null;
    },
    async findLatestByDocumentForUser(documentId, userId) {
      const matching = Array.from(jobs.values()).filter(
        (j) => j.documentId === documentId && j.userId === userId
      );
      return matching.length > 0 ? matching[matching.length - 1] : null;
    },
    async create(input: CreateSummarizationJobInput) {
      const now = new Date();
      const rec: SummarizationJobRecord = {
        id: `job-${jobs.size + 1}`,
        userId: input.userId,
        documentId: input.documentId ?? null,
        status: "QUEUED",
        aiProvider: input.aiProvider,
        modelName: input.modelName,
        targetWordCount: input.targetWordCount ?? null,
        errorMessage: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      jobs.set(rec.id, rec);
      return rec;
    },
    async updateStatusForUser(params) {
      const j = jobs.get(params.id);
      if (!j || j.userId !== params.userId) return null;
      const updated = { ...j, ...params };
      jobs.set(j.id, updated);
      return updated;
    },
    async listByUser() {
      return { items: [], nextCursor: null };
    },
  };

  const chunkRepository: DocumentChunkRepository = {
    async createMany(items: CreateDocumentChunkInput[]) {
      for (const item of items) {
        const list = chunks.get(item.documentId) ?? [];
        list.push({
          id: `chunk-${item.documentId}-${item.chunkIndex}`,
          documentId: item.documentId,
          userId: item.userId,
          chunkIndex: item.chunkIndex,
          pageNumber: item.pageNumber ?? null,
          content: item.content,
          tokenCount: item.tokenCount ?? null,
          metadata: item.metadata ?? null,
          embeddingModel: item.embeddingModel ?? "gemini-embedding-001",
          embeddingDimensions: item.embeddingDimensions ?? 768,
          embeddingStatus: "PENDING",
          createdAt: new Date(),
        });
        chunks.set(item.documentId, list);
      }
      return items.length;
    },
    async updateChunkEmbedding({ chunkId, userId, embeddingModel, embeddingDimensions }) {
      for (const list of chunks.values()) {
        const c = list.find((item) => item.id === chunkId && item.userId === userId);
        if (c) {
          c.embeddingStatus = "READY";
          c.embeddingModel = embeddingModel;
          c.embeddingDimensions = embeddingDimensions;
        }
      }
    },
    async markChunkEmbeddingFailed(chunkId, userId) {
      for (const list of chunks.values()) {
        const c = list.find((item) => item.id === chunkId && item.userId === userId);
        if (c) c.embeddingStatus = "FAILED";
      }
    },
    async updateChunkMetadataForUser({ chunkId, userId, metadata }) {
      for (const list of chunks.values()) {
        const c = list.find((item) => item.id === chunkId && item.userId === userId);
        if (c) c.metadata = metadata;
      }
    },
    async listByDocumentForUser(documentId, userId) {
      return (chunks.get(documentId) ?? []).filter((c) => c.userId === userId);
    },
    async deleteByDocumentForUser() {
      return 0;
    },
    async similaritySearch({
      userId,
      documentIds,
      collectionType,
      filacSection,
      topK = 5,
    }) {
      const results: SimilarChunkMatch[] = [];
      for (const [docId, list] of chunks.entries()) {
        if (documentIds && !documentIds.includes(docId)) continue;
        const doc = docs.get(docId);
        for (const c of list) {
          if (c.userId !== userId || c.embeddingStatus !== "READY") continue;
          const meta = (c.metadata ?? {}) as Record<string, unknown>;
          if (collectionType && meta.collectionType !== collectionType) continue;
          if (filacSection && meta.filacSection !== filacSection) continue;
          results.push({
            chunkId: c.id,
            documentId: c.documentId,
            fileName: doc?.fileName ?? "doc.pdf",
            pageNumber: c.pageNumber,
            chunkIndex: c.chunkIndex,
            content: c.content,
            metadata: c.metadata,
            similarity: collectionType === "FILAC_KNOWLEDGE" ? 0.85 : 0.78,
          });
        }
      }
      return results.slice(0, topK);
    },
  };

  const usageRepo: UsageEventRepository = {
    async create(input) {
      const rec: UsageEventRecord = {
        id: `usage-${usageEvents.length + 1}`,
        userId: input.userId,
        provider: input.provider,
        modelName: input.modelName,
        tokensIn: input.tokensIn,
        tokensOut: input.tokensOut,
        cacheHit: Boolean(input.cacheHit),
        createdAt: new Date(),
      };
      usageEvents.push(rec);
      return rec;
    },
    async listByUser() {
      return { items: usageEvents, nextCursor: null };
    },
    async getTotalsForUserSince() {
      return {
        totalRequests: usageEvents.length,
        totalTokensIn: usageEvents.reduce((s, e) => s + e.tokensIn, 0),
        totalTokensOut: usageEvents.reduce((s, e) => s + e.tokensOut, 0),
        cacheHits: 0,
      };
    },
  };

  const storage: DocumentStorageAdapter = {
    isConfigured: () => true,
    uploadPrivateBuffer: vi.fn(),
    downloadPrivateBuffer: vi.fn(),
    getSignedDownloadUrl: vi.fn(),
    deleteObject: vi.fn(),
  };

  const deps: DocumentsRouteDeps = {
    userRepository,
    documentRepository,
    jobRepository,
    chunkRepository,
    usageService: new UsageService(usageRepo),
    storage,
    verifySession: async () => ({
      id: activeAuthId,
      email: `${activeAuthId}@example.com`,
      displayName: "Counsel",
    }),
  };

  return { deps, jobs, chunks, usageEvents, chunkRepository };
}

describe("Phase 3.5 – Hybrid RAG Engine (FILAC-First + Original Evidence)", () => {
  it("blocks indexing of OCR_REQUIRED scanned PDFs", async () => {
    const { deps } = createHybridHarness("auth-user-1");
    const doc = await deps.documentRepository.create({
      id: "doc-ocr-1",
      userId: "user-1",
      fileName: "scanned.pdf",
      mimeType: "application/pdf",
      byteSize: 1000,
      sha256Hash: "hash-ocr",
      storagePath: "user-1/documents/doc-ocr-1/scanned.pdf",
    });
    const j = await deps.jobRepository.create({
      userId: "user-1",
      documentId: doc.id,
      aiProvider: "gemini",
      modelName: "gemini-3.5-flash-lite",
    });
    await deps.jobRepository.updateStatusForUser({
      id: j.id,
      userId: "user-1",
      status: "FAILED",
      errorMessage: "OCR_REQUIRED: Scanned PDF",
    });

    const service = new HybridIndexingService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
    });

    await expect(
      service.indexDocument({ documentId: doc.id, userId: "user-1" })
    ).rejects.toMatchObject({ code: "OCR_REQUIRED_BLOCKED", statusCode: 422 });
  });

  it("indexes FILAC + Original Evidence, reuses unchanged embeddings, and recovers from partial failure", async () => {
    const { deps, usageEvents, chunkRepository } =
      createHybridHarness("auth-user-1");

    const doc = await deps.documentRepository.create({
      id: "doc-r-1",
      userId: "user-1",
      fileName: "appeal.pdf",
      mimeType: "application/pdf",
      byteSize: 2048,
      sha256Hash: "hash-r1",
      storagePath: "user-1/documents/doc-r-1/appeal.pdf",
      pageCount: 2,
      extractedText: "Suit filed on 10 Jan 2022.",
    });

    await chunkRepository.createMany([
      {
        documentId: doc.id,
        userId: "user-1",
        chunkIndex: 0,
        pageNumber: 1,
        content: "Suit filed on 10 Jan 2022 for specific performance.",
        metadata: {
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "FACTS",
          phase33Consolidated: makeSampleConsolidated(doc.id),
          phase34FilacSummaries: [makeSampleFilac(doc.id)],
        },
      },
    ]);

    let failFilac = true;
    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(),
      embedTexts: vi.fn(async (texts: string[]) => {
        if (failFilac && texts.some((t) => t.includes("[FILAC:"))) {
          throw new Error("Transient embedding error");
        }
        return {
          embeddings: texts.map((_, i) => unitVec(i + 1)),
          provider: "groq" as const,
          modelName: "nomic-ai/nomic-embed-text-v1.5",
          dimensions: 768,
          durationMs: 10,
        };
      }),
    };

    const service = new HybridIndexingService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      usageService: deps.usageService,
    });

    // 1. Partial failure on batch 2 (batch 1 succeeds with batchSize=1 -> 1 evidence chunk)
    const partial = await service.indexDocument({
      documentId: doc.id,
      userId: "user-1",
      batchSize: 1,
      providerAdapter: provider,
    });
    expect(partial.status).toBe("PARTIAL_FAILURE");
    expect(partial.embeddedCount).toBe(1);
    expect(partial.failedCount).toBe(5);

    // 2. Retry reuses the 1 already-READY chunk and embeds remaining 5 FILAC chunks
    failFilac = false;
    const recovered = await service.indexDocument({
      documentId: doc.id,
      userId: "user-1",
      batchSize: 10,
      providerAdapter: provider,
    });
    expect(recovered.status).toBe("COMPLETED");
    expect(recovered.reusedCount).toBe(1);
    expect(recovered.embeddedCount).toBe(5);

    // 3. Idempotent repeat call reuses all 6 chunks with 0 embedding API calls
    const repeat = await service.indexDocument({
      documentId: doc.id,
      userId: "user-1",
      providerAdapter: provider,
    });
    expect(repeat.reusedCount).toBe(6);
    expect(repeat.embeddingApiCalls).toBe(0);
    expect(usageEvents.length).toBeGreaterThanOrEqual(2);
  });

  it("performs FILAC-first hybrid retrieval, selective evidence lookup, citation validation, caching, and security checks", async () => {
    const { deps, chunkRepository } = createHybridHarness("auth-user-1");

    const doc = await deps.documentRepository.create({
      id: "doc-r-1",
      userId: "user-1",
      fileName: "appeal.pdf",
      mimeType: "application/pdf",
      byteSize: 2048,
      sha256Hash: "hash-r1",
      storagePath: "user-1/documents/doc-r-1/appeal.pdf",
      pageCount: 2,
      extractedText: "Suit filed on 10 Jan 2022.",
    });

    await chunkRepository.createMany([
      {
        documentId: doc.id,
        userId: "user-1",
        chunkIndex: 0,
        pageNumber: 1,
        content: "Suit filed on 10 Jan 2022 for specific performance.",
        metadata: {
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "FACTS",
          phase33Consolidated: makeSampleConsolidated(doc.id),
          phase34FilacSummaries: [makeSampleFilac(doc.id)],
        },
      },
    ]);

    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      embedTexts: vi.fn(async (texts: string[]) => ({
        embeddings: texts.map(() => unitVec(1)),
        provider: "groq" as const,
        modelName: "nomic-ai/nomic-embed-text-v1.5",
        dimensions: 768,
        durationMs: 5,
      })),
      generateStructured: vi.fn(async () => ({
        data: {
          answer: "The suit was filed on 10 Jan 2022 and is within limitation.",
          explanation: "Article 54 provides 3 years from refusal in 2020.",
          relevantFilacSections: ["FACTS", "CONCLUSION"],
          citedChunkIds: ["chunk-doc-r-1-100000", "chunk-doc-r-1-0", "fabricated-id"],
          uncertaintyOrLimitations: "",
          hasConflictingPassages: false,
        } as never,
        provider: "groq" as const,
        modelName: "gemini-3.5-flash-lite",
        usage: { tokensIn: 300, tokensOut: 90 },
        durationMs: 20,
      })),
    };

    const indexer = new HybridIndexingService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
    });
    await indexer.indexDocument({
      documentId: doc.id,
      userId: "user-1",
      providerAdapter: provider,
    });

    // Intent classification
    const intent = analyzeLegalQueryIntent(
      "Quote the exact wording of the facts on page 1"
    );
    expect(intent.targetSections).toContain("FACTS");
    expect(intent.needsExactWording).toBe(true);

    // Hybrid retrieval
    const retrieval = await retrieveHybridLegalContext({
      userId: "user-1",
      question: "Quote the exact wording of the facts on page 1",
      documentIds: [doc.id],
      chunkRepository: deps.chunkRepository!,
      providerAdapter: provider,
    });
    expect(retrieval.filacPassages.length).toBeGreaterThan(0);
    expect(retrieval.evidencePassages.length).toBeGreaterThan(0);
    expect(retrieval.contextText).toContain("[EVIDENCE_PASSAGE_START");

    // Citation validation rejects fabricated-id
    const citCheck = validateAndBuildHybridCitations(
      ["chunk-doc-r-1-100000", "fabricated-id"],
      retrieval.mergedPassages
    );
    expect(citCheck.validCitations).toHaveLength(1);
    expect(citCheck.rejectedChunkIds).toEqual(["fabricated-id"]);

    // Q&A + query cache + GET by queryId
    const qaService = new HybridQaService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      usageService: deps.usageService,
    });
    const ans1 = await qaService.askQuestion({
      userId: "user-1",
      documentId: doc.id,
      question: "Quote the exact wording of the facts on page 1",
      providerAdapter: provider,
    });
    expect(ans1.verificationStatus).toBe("PARTIALLY_VERIFIED"); // fabricated-id rejected
    expect(ans1.citations).toHaveLength(2);
    expect(ans1.metrics.cacheHit).toBe(false);

    const ans2 = await qaService.askQuestion({
      userId: "user-1",
      documentId: doc.id,
      question: "Quote the exact wording of the facts on page 1",
      providerAdapter: provider,
    });
    expect(ans2.metrics.cacheHit).toBe(true);

    const fetched = await handleGetDocumentRagQueryById(
      new NextRequest(
        `http://localhost/api/documents/${doc.id}/rag/query/${ans1.queryId}`,
        { headers: { authorization: "Bearer u1" } }
      ),
      doc.id,
      ans1.queryId,
      deps
    );
    expect(fetched.status).toBe(200);

    // Security: Unauthenticated (401) & Cross-user (404)
    const unauthIndex = await handleIndexDocumentById(
      new NextRequest(`http://localhost/api/documents/${doc.id}/index`, {
        method: "POST",
      }),
      doc.id,
      {
        ...deps,
        verifySession: async () => {
          throw new AuthenticationError("Unauthorized");
        },
      }
    );
    expect(unauthIndex.status).toBe(401);

    const { deps: user2Deps } = createHybridHarness("auth-user-2");
    user2Deps.documentRepository = deps.documentRepository;
    user2Deps.jobRepository = deps.jobRepository;
    user2Deps.chunkRepository = deps.chunkRepository;

    const crossStatus = await handleGetDocumentIndexStatusById(
      new NextRequest(`http://localhost/api/documents/${doc.id}/index`, {
        headers: { authorization: "Bearer u2" },
      }),
      doc.id,
      user2Deps
    );
    expect(crossStatus.status).toBe(404);

    const crossQuery = await handleDocumentRagQueryById(
      new NextRequest(`http://localhost/api/documents/${doc.id}/rag/query`, {
        method: "POST",
        headers: { authorization: "Bearer u2" },
        body: JSON.stringify({ question: "What happened?" }),
      }),
      doc.id,
      user2Deps
    );
    expect(crossQuery.status).toBe(404);
  });
});
