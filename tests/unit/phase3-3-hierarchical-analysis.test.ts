import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { countLegalTokens } from "@/lib/ai/analysis/tokenizer";
import { segmentProvenanceUnits } from "@/lib/ai/analysis/legal-segmenter";
import {
  analyzeLegalSegment,
  SectionValidationError,
  validateSectionFindingsProvenance,
} from "@/lib/ai/analysis/section-analyzer";
import { consolidateLegalFindings } from "@/lib/ai/analysis/consolidation-engine";
import {
  HierarchicalAnalysisError,
  HierarchicalAnalysisService,
} from "@/lib/services/hierarchical-analysis.service";
import {
  handleAnalyzeDocumentById,
  handleGetDocumentAnalysisById,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { AuthenticationError } from "@/lib/auth/supabase-auth";
import { UsageService } from "@/lib/services/usage.service";
import type { AIProviderAdapter } from "@/lib/ai/types";
import type {
  CreateDocumentChunkInput,
  CreateDocumentInput,
  CreateSummarizationJobInput,
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRecord,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
  UsageEventRecord,
  UsageEventRepository,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";
import type { DocumentStorageAdapter } from "@/lib/storage/types";

function createAnalysisHarness(activeAuthId = "auth-user-1") {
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
    async updateExtractionForUser(params) {
      const d = docs.get(params.id);
      if (!d || d.userId !== params.userId) return null;
      const updated = { ...d, pageCount: params.pageCount, extractedText: params.extractedText };
      docs.set(d.id, updated);
      return updated;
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
      const updated = {
        ...j,
        status: params.status,
        errorMessage: params.errorMessage !== undefined ? params.errorMessage : j.errorMessage,
        startedAt: params.startedAt !== undefined ? params.startedAt : j.startedAt,
        completedAt: params.completedAt !== undefined ? params.completedAt : j.completedAt,
      };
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
          id: `chunk-${item.documentId}-${list.length + 1}`,
          documentId: item.documentId,
          userId: item.userId,
          chunkIndex: item.chunkIndex,
          pageNumber: item.pageNumber ?? null,
          content: item.content,
          tokenCount: item.tokenCount ?? null,
          metadata: item.metadata ?? null,
          embeddingModel: "googleai/gemini-embedding-001",
          embeddingDimensions: 768,
          embeddingStatus: "PENDING",
          createdAt: new Date(),
        });
        chunks.set(item.documentId, list);
      }
      return items.length;
    },
    async updateChunkEmbedding() {},
    async markChunkEmbeddingFailed() {},
    async updateChunkMetadataForUser({ chunkId, userId, metadata }) {
      for (const list of chunks.values()) {
        const found = list.find((c) => c.id === chunkId && c.userId === userId);
        if (found) found.metadata = metadata;
      }
    },
    async listByDocumentForUser(documentId, userId) {
      return (chunks.get(documentId) ?? []).filter((c) => c.userId === userId);
    },
    async deleteByDocumentForUser() {
      return 0;
    },
    async similaritySearch() {
      return [];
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

  return { deps, docs, jobs, chunks, usageEvents, chunkRepository };
}

describe("Phase 3.3 – Hierarchical Legal Analysis Engine", () => {
  it("segments small and large multi-page judgments while preserving headings, paragraphs, overlap, and token bounds", () => {
    const units = Array.from({ length: 24 }, (_, idx) => ({
      chunkIndex: idx,
      pageNumber: Math.floor(idx / 2) + 1,
      paragraphNumber: idx + 1,
      sectionHeading: idx < 12 ? "FACTS" : "ANALYSIS",
      normalizedText: `[${idx + 1}] The appellant contended under Section 302 of the Indian Penal Code that procedural safeguards on page ${Math.floor(idx / 2) + 1} were violated during trial proceedings.`,
    }));

    const smallSegs = segmentProvenanceUnits({
      documentId: "doc-small",
      units: units.slice(0, 2),
      options: { maxSegmentTokens: 2400, overlapTokens: 200 },
    });
    expect(smallSegs).toHaveLength(1);
    expect(smallSegs[0].pageNumbers).toEqual([1]);

    const largeSegs = segmentProvenanceUnits({
      documentId: "doc-large",
      units,
      options: { maxSegmentTokens: 420, overlapTokens: 80 },
    });
    expect(largeSegs.length).toBeGreaterThan(2);
    expect(largeSegs[1].overlapContext.length).toBeGreaterThan(0);
    expect(largeSegs.some((s) => s.sectionHeadings.includes("ANALYSIS"))).toBe(true);
    expect(countLegalTokens(largeSegs[0].content)).toBeLessThanOrEqual(600);
  });

  it("validates provenance and rejects fabricated page/paragraph references or mislabeled party allegations", () => {
    const segment = segmentProvenanceUnits({
      documentId: "doc-v",
      units: [
        {
          chunkIndex: 0,
          pageNumber: 2,
          paragraphNumber: 5,
          sectionHeading: "FACTS",
          normalizedText: "[5] Plaintiff alleged breach of contract.",
        },
      ],
    })[0];

    const invalid = validateSectionFindingsProvenance(
      {
        findings: [
          {
            findingId: "f-1",
            category: "JUDICIAL_FINDINGS",
            attribution: "PARTY_ALLEGATION",
            statement: "Plaintiff alleged breach of contract.",
            supportingPassage: "Plaintiff alleged breach of contract.",
            pageNumber: 9,
            paragraphNumber: 99,
            sectionHeading: "FACTS",
            sourceSegmentId: segment.segmentId,
            confidence: "HIGH",
            verificationStatus: "EXTRACTED_CANDIDATE",
          },
        ],
        unresolvedQuestions: [],
        segmentSummary: "Summary",
      },
      segment,
      3
    );

    expect(invalid.valid).toBe(false);
    expect(invalid.reasons.length).toBe(3);
  });

  it("retries recoverable provenance validation failures and fails after exhausting bounded retries", async () => {
    const segment = segmentProvenanceUnits({
      documentId: "doc-retry",
      units: [
        {
          chunkIndex: 0,
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "FACTS",
          normalizedText: "[1] Appellant filed Civil Appeal No. 10 of 2024.",
        },
      ],
    })[0];

    let callCount = 0;
    const recoveringProvider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      embedTexts: vi.fn(),
      generateStructured: vi.fn(async () => {
        callCount += 1;
        return {
          data: {
            findings: [
              {
                findingId: "f-1",
                category: "PROCEDURAL_HISTORY",
                attribution: "PROCEDURAL_RECORD",
                statement: "Appellant filed Civil Appeal No. 10 of 2024.",
                supportingPassage: "Appellant filed Civil Appeal No. 10 of 2024.",
                pageNumber: callCount === 1 ? 99 : 1,
                paragraphNumber: 1,
                sectionHeading: "FACTS",
                sourceSegmentId: segment.segmentId,
                confidence: "HIGH",
                verificationStatus: "EXTRACTED_CANDIDATE",
              },
            ],
            unresolvedQuestions: [],
            segmentSummary: "Appeal filing.",
          } as never,
          provider: "groq" as const,
          modelName: "gemini-3.5-flash-lite",
          usage: { tokensIn: 120, tokensOut: 40 },
          durationMs: 10,
        };
      }),
    };

    const recovered = await analyzeLegalSegment({
      segment,
      totalPageCount: 2,
      providerAdapter: recoveringProvider,
      maxValidationRetries: 1,
    });
    expect(recovered.retryCount).toBe(1);
    expect(recovered.tokensIn).toBe(240);

    const alwaysInvalidProvider: AIProviderAdapter = {
      ...recoveringProvider,
      generateStructured: vi.fn(async () => ({
        data: {
          findings: [
            {
              findingId: "bad",
              category: "FACTS",
              attribution: "PROCEDURAL_RECORD",
              statement: "Invalid page citation.",
              supportingPassage: "Invalid page citation.",
              pageNumber: 50,
              paragraphNumber: 1,
              sectionHeading: "FACTS",
              sourceSegmentId: segment.segmentId,
              confidence: "LOW",
              verificationStatus: "EXTRACTED_CANDIDATE",
            },
          ],
          unresolvedQuestions: [],
          segmentSummary: "Bad.",
        } as never,
        provider: "groq" as const,
        modelName: "openai/gpt-oss-120b",
        usage: { tokensIn: 50, tokensOut: 20 },
        durationMs: 5,
      })),
    };

    await expect(
      analyzeLegalSegment({
        segment,
        totalPageCount: 2,
        providerAdapter: alwaysInvalidProvider,
        maxValidationRetries: 1,
      })
    ).rejects.toBeInstanceOf(SectionValidationError);
  });

  it("consolidates findings: merges duplicates, preserves distinct events, orders chronologically, flags conflicts & missing evidence", () => {
    const consolidated = consolidateLegalFindings({
      documentId: "doc-c",
      segmentResults: [
        {
          segmentId: "doc-c:seg:1",
          segmentOrder: 1,
          anchorChunkIndex: 2,
          status: "COMPLETED",
          provider: "gemini",
          modelName: "gemini-3.5-flash-lite",
          tokensIn: 100,
          tokensOut: 50,
          retryCount: 0,
          durationMs: 10,
          segmentSummary: "Analysis",
          unresolvedQuestions: ["Whether sanction under Section 197 CrPC was obtained?"],
          findings: [
            {
              findingId: "f3",
              category: "JUDICIAL_FINDINGS",
              attribution: "JUDICIAL_FINDING",
              statement: "Notice under Section 80 CPC was not served prior to filing suit.",
              supportingPassage: "Notice under Section 80 CPC was not served.",
              pageNumber: 3,
              paragraphNumber: 8,
              sectionHeading: "FINDINGS",
              sourceSegmentId: "doc-c:seg:1",
              confidence: "HIGH",
              verificationStatus: "EXTRACTED_CANDIDATE",
            },
          ],
        },
        {
          segmentId: "doc-c:seg:0",
          segmentOrder: 0,
          anchorChunkIndex: 0,
          status: "COMPLETED",
          provider: "gemini",
          modelName: "gemini-3.5-flash-lite",
          tokensIn: 100,
          tokensOut: 50,
          retryCount: 0,
          durationMs: 10,
          segmentSummary: "Facts",
          unresolvedQuestions: [],
          findings: [
            {
              findingId: "f1",
              category: "PARTY_ARGUMENTS",
              attribution: "PARTY_ALLEGATION",
              statement: "Plaintiff claimed notice under Section 80 CPC was served prior to filing suit.",
              supportingPassage: "Plaintiff claimed notice under Section 80 CPC was served.",
              pageNumber: 1,
              paragraphNumber: 2,
              sectionHeading: "FACTS",
              sourceSegmentId: "doc-c:seg:0",
              confidence: "HIGH",
              verificationStatus: "EXTRACTED_CANDIDATE",
            },
            {
              findingId: "f2",
              category: "PARTY_ARGUMENTS",
              attribution: "PARTY_ALLEGATION",
              statement: "Plaintiff claimed notice under Section 80 CPC was served prior to filing suit.",
              supportingPassage: "Notice under Section 80 CPC was served.",
              pageNumber: 2,
              paragraphNumber: 4,
              sectionHeading: "FACTS",
              sourceSegmentId: "doc-c:seg:0",
              confidence: "HIGH",
              verificationStatus: "EXTRACTED_CANDIDATE",
            },
            {
              findingId: "f4",
              category: "PARTY_ARGUMENTS",
              attribution: "PARTY_ALLEGATION",
              statement: "Appellant alleged arbitrary seizure of bank accounts on 12 May 2021.",
              supportingPassage: "Seizure of bank accounts on 12 May 2021.",
              pageNumber: 2,
              paragraphNumber: 5,
              sectionHeading: "FACTS",
              sourceSegmentId: "doc-c:seg:0",
              confidence: "MEDIUM",
              verificationStatus: "EXTRACTED_CANDIDATE",
            },
          ],
        },
      ],
    });

    expect(consolidated.stats.duplicateMergedCount).toBe(1);
    expect(consolidated.findings[0].sourceLocations[0].pageNumber).toBe(1);
    expect(consolidated.findings[0].sourceLocations).toHaveLength(2);
    expect(consolidated.conflicts.length).toBeGreaterThanOrEqual(1);
    expect(consolidated.conflicts[0].resolutionStatus).toBe("UNRESOLVED_CONFLICT");
    expect(consolidated.missingEvidence.length).toBeGreaterThanOrEqual(1);
    expect(consolidated.unresolvedQuestions).toHaveLength(1);
  });

  it("handles bounded concurrency, partial failure recovery, idempotency, usage logging, and security", async () => {
    const { deps, docs, jobs, chunks, usageEvents, chunkRepository } =
      createAnalysisHarness("auth-user-1");

    const doc = await deps.documentRepository.create({
      id: "doc-h-1",
      userId: "user-1",
      fileName: "judgment.pdf",
      mimeType: "application/pdf",
      byteSize: 1000,
      sha256Hash: "hash-h1",
      storagePath: "user-1/documents/doc-h-1/judgment.pdf",
      pageCount: 2,
      extractedText: "Page 1 text\n\nPage 2 text",
    });

    await chunkRepository.createMany([
      {
        documentId: doc.id,
        userId: "user-1",
        chunkIndex: 0,
        pageNumber: 1,
        content: "[1] ".repeat(90) + "First segment fact under Section 10.",
        metadata: { pageNumber: 1, paragraphNumber: 1, sectionHeading: "FACTS" },
      },
      {
        documentId: doc.id,
        userId: "user-1",
        chunkIndex: 1,
        pageNumber: 2,
        content: "[2] ".repeat(90) + "Second segment court finding under Section 10.",
        metadata: { pageNumber: 2, paragraphNumber: 2, sectionHeading: "FINDINGS" },
      },
    ]);

    let failSecondSegment = true;
    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      embedTexts: vi.fn(),
      generateStructured: vi.fn(async ({ userPrompt }) => {
        const isSeg1 = userPrompt.includes("doc-h-1:seg:1");
        if (isSeg1 && failSecondSegment) {
          throw new Error("Transient upstream failure on segment 1");
        }
        return {
          data: {
            findings: [
              {
                findingId: isSeg1 ? "f-s1" : "f-s0",
                category: isSeg1 ? "JUDICIAL_FINDINGS" : "FACTS",
                attribution: isSeg1 ? "JUDICIAL_FINDING" : "PROCEDURAL_RECORD",
                statement: isSeg1
                  ? "Court held Section 10 applies."
                  : "Petition filed under Section 10.",
                supportingPassage: isSeg1
                  ? "Second segment court finding under Section 10."
                  : "First segment fact under Section 10.",
                pageNumber: isSeg1 ? 2 : 1,
                paragraphNumber: isSeg1 ? 2 : 1,
                sectionHeading: isSeg1 ? "FINDINGS" : "FACTS",
                sourceSegmentId: isSeg1 ? "doc-h-1:seg:1" : "doc-h-1:seg:0",
                confidence: "HIGH",
                verificationStatus: "EXTRACTED_CANDIDATE",
              },
            ],
            unresolvedQuestions: [],
            segmentSummary: "Segment summary.",
          } as never,
          provider: "groq" as const,
          modelName: "gemini-3.5-flash-lite",
          usage: { tokensIn: 200, tokensOut: 60 },
          durationMs: 15,
        };
      }),
    };

    const service = new HierarchicalAnalysisService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      usageService: deps.usageService,
    });

    // 1. Partial failure: segment 0 succeeds and checkpoints, segment 1 fails
    const partial = await service.analyzeDocument({
      documentId: doc.id,
      userId: "user-1",
      providerAdapter: provider,
      segmentationOptions: { maxSegmentTokens: 400, overlapTokens: 0 },
      concurrency: 1,
    });
    expect(partial.status).toBe("PARTIAL_FAILURE");
    expect(partial.completedSegments).toBe(1);
    expect(partial.failedSegments).toBe(1);
    expect(usageEvents).toHaveLength(1);

    // 2. Recovery: reuses segment 0 checkpoint without re-calling LLM for segment 0
    failSecondSegment = false;
    const recovered = await service.analyzeDocument({
      documentId: doc.id,
      userId: "user-1",
      providerAdapter: provider,
      segmentationOptions: { maxSegmentTokens: 400, overlapTokens: 0 },
      concurrency: 2,
    });
    expect(recovered.status).toBe("COMPLETED");
    expect(recovered.reusedSegments).toBe(1);
    expect(recovered.totalModelCalls).toBe(1);
    expect(usageEvents).toHaveLength(2);
    expect(recovered.consolidated?.findings.length).toBe(2);

    // 3. Idempotent repeat call
    const repeat = await service.analyzeDocument({
      documentId: doc.id,
      userId: "user-1",
      providerAdapter: provider,
    });
    expect(repeat.deduplicated).toBe(true);
    expect(repeat.totalModelCalls).toBe(0);

    // 4. Active PROCESSING conflict (409)
    const latestJob = Array.from(jobs.values())[0];
    latestJob.status = "PROCESSING";
    latestJob.startedAt = new Date();
    await expect(
      service.analyzeDocument({
        documentId: doc.id,
        userId: "user-1",
        forceReanalyze: true,
        providerAdapter: provider,
      })
    ).rejects.toBeInstanceOf(HierarchicalAnalysisError);
    latestJob.status = "COMPLETED";

    // 5. Security: Unauthenticated (401) and Cross-user (404)
    const unauthReq = new NextRequest("http://localhost/api/documents/doc-h-1/analyze", {
      method: "POST",
    });
    const unauthRes = await handleAnalyzeDocumentById(unauthReq, doc.id, {
      ...deps,
      verifySession: async () => {
        throw new AuthenticationError("Unauthorized");
      },
    });
    expect(unauthRes.status).toBe(401);

    const { deps: user2Deps } = createAnalysisHarness("auth-user-2");
    user2Deps.documentRepository = deps.documentRepository;
    user2Deps.jobRepository = deps.jobRepository;
    user2Deps.chunkRepository = deps.chunkRepository;
    const crossGet = new NextRequest("http://localhost/api/documents/doc-h-1/analyze", {
      method: "GET",
      headers: { authorization: "Bearer u2" },
    });
    const crossRes = await handleGetDocumentAnalysisById(crossGet, doc.id, user2Deps);
    expect(crossRes.status).toBe(404);

    // Authorized GET returns consolidated analysis
    const okGet = new NextRequest("http://localhost/api/documents/doc-h-1/analyze", {
      method: "GET",
      headers: { authorization: "Bearer u1" },
    });
    const okGetRes = await handleGetDocumentAnalysisById(okGet, doc.id, deps);
    expect(okGetRes.status).toBe(200);
    expect(docs.get(doc.id)?.id).toBe(doc.id);
    expect(chunks.get(doc.id)?.length).toBe(2);
  });
});
