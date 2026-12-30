import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  FilacSummaryPayloadSchema,
  mapHistoricalSummaryToFilacView,
} from "@/lib/ai/schemas/filac-summary.schema";
import {
  validateAndGroundFilacSection,
  validateFilacCrossSectionConsistency,
} from "@/lib/ai/filac/filac-quality-validator";
import { FilacGenerationService } from "@/lib/services/filac-generation.service";
import {
  handleGenerateFilacById,
  handleGetFilacById,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { AuthenticationError } from "@/lib/auth/supabase-auth";
import { UsageService } from "@/lib/services/usage.service";
import type { ConsolidatedAnalysisResult } from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type { AIProviderAdapter } from "@/lib/ai/types";
import type {
  CreateDocumentChunkInput,
  CreateDocumentInput,
  CreateSummarizationJobInput,
  CreateSummaryInput,
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRecord,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
  SummaryRecord,
  SummaryRepository,
  UsageEventRecord,
  UsageEventRepository,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";
import type { DocumentStorageAdapter } from "@/lib/storage/types";

function makeSampleConsolidated(docId = "doc-f-1"): ConsolidatedAnalysisResult {
  return {
    documentId: docId,
    analysisVersion: "3.3.0",
    consolidatedAt: new Date().toISOString(),
    findings: [
      {
        findingId: "cf-1",
        category: "FACTS",
        attribution: "PROCEDURAL_RECORD",
        statement: "Appellant filed suit for specific performance on 10 Jan 2022.",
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
      {
        findingId: "cf-2",
        category: "LEGAL_ISSUES",
        attribution: "COURT_OBSERVATION",
        statement: "Whether the suit is barred by limitation under Article 54.",
        confidence: "HIGH",
        verificationStatus: "EXTRACTED_CANDIDATE",
        chronologyOrder: 1,
        sourceLocations: [
          {
            pageNumber: 1,
            paragraphNumber: 3,
            sectionHeading: "ISSUES",
            sourceSegmentId: `${docId}:seg:0`,
            supportingPassage: "Issue: limitation under Article 54.",
          },
        ],
        relatedFindingIds: ["cf-3"],
        mergedFromCount: 1,
      },
      {
        findingId: "cf-3",
        category: "STATUTES_AND_PROVISIONS",
        attribution: "COURT_OBSERVATION",
        statement: "Article 54 of the Limitation Act, 1963 prescribes 3 years.",
        confidence: "HIGH",
        verificationStatus: "EXTRACTED_CANDIDATE",
        chronologyOrder: 2,
        sourceLocations: [
          {
            pageNumber: 2,
            paragraphNumber: 4,
            sectionHeading: "LAW",
            sourceSegmentId: `${docId}:seg:0`,
            supportingPassage: "Article 54 of the Limitation Act, 1963.",
          },
        ],
        relatedFindingIds: ["cf-2"],
        mergedFromCount: 1,
      },
      {
        findingId: "cf-4",
        category: "COURT_REASONING",
        attribution: "JUDICIAL_FINDING",
        statement: "Time ran from refusal of performance in 2020, so the 2022 suit is within 3 years.",
        confidence: "HIGH",
        verificationStatus: "EXTRACTED_CANDIDATE",
        chronologyOrder: 3,
        sourceLocations: [
          {
            pageNumber: 2,
            paragraphNumber: 7,
            sectionHeading: "REASONING",
            sourceSegmentId: `${docId}:seg:0`,
            supportingPassage: "Refusal occurred in 2020; suit in 2022 is timely.",
          },
        ],
        relatedFindingIds: ["cf-3"],
        mergedFromCount: 1,
      },
      {
        findingId: "cf-5",
        category: "INTERIM_OR_FINAL_DECISIONS",
        attribution: "JUDICIAL_FINDING",
        statement: "Appeal allowed; decree of specific performance restored with costs.",
        confidence: "HIGH",
        verificationStatus: "EXTRACTED_CANDIDATE",
        chronologyOrder: 4,
        sourceLocations: [
          {
            pageNumber: 3,
            paragraphNumber: 10,
            sectionHeading: "ORDER",
            sourceSegmentId: `${docId}:seg:0`,
            supportingPassage: "Appeal allowed with costs.",
          },
        ],
        relatedFindingIds: [],
        mergedFromCount: 1,
      },
      {
        findingId: "cf-6",
        category: "PARTY_ARGUMENTS",
        attribution: "COUNSEL_ARGUMENT",
        statement: "Respondent counsel argued limitation began in 2018.",
        confidence: "MEDIUM",
        verificationStatus: "EXTRACTED_CANDIDATE",
        chronologyOrder: 5,
        sourceLocations: [
          {
            pageNumber: 2,
            paragraphNumber: 5,
            sectionHeading: "ARGUMENTS",
            sourceSegmentId: `${docId}:seg:0`,
            supportingPassage: "Counsel argued limitation ran from 2018.",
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
      totalRawFindings: 6,
      consolidatedFindingCount: 6,
      duplicateMergedCount: 0,
      conflictCount: 0,
      missingEvidenceCount: 0,
      provenanceCoverageRatio: 1,
    },
  };
}

function createFilacHarness(activeAuthId = "auth-user-1") {
  const users = new Map<string, UserRecord>();
  const docs = new Map<string, DocumentRecord>();
  const jobs = new Map<string, SummarizationJobRecord>();
  const chunks = new Map<string, DocumentChunkRecord[]>();
  const summaries = new Map<string, SummaryRecord>();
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

  const summaryRepository: SummaryRepository = {
    async findByIdForUser(id, userId) {
      const s = summaries.get(id);
      return s && s.userId === userId ? s : null;
    },
    async listByUserId(userId) {
      return Array.from(summaries.values()).filter((s) => s.userId === userId);
    },
    async listByUser({ userId }) {
      const items = Array.from(summaries.values()).filter((s) => s.userId === userId);
      return { items, nextCursor: null };
    },
    async create(input: CreateSummaryInput) {
      const now = new Date();
      const rec: SummaryRecord = {
        id: `sum-${summaries.size + 1}`,
        userId: input.userId,
        documentId: input.documentId ?? null,
        jobId: input.jobId ?? null,
        legacyFirestoreId: null,
        facts: input.facts,
        issues: input.issues,
        law: input.law,
        analysis: input.analysis,
        conclusion: input.conclusion,
        createdAt: now,
        updatedAt: now,
      };
      summaries.set(rec.id, rec);
      return rec;
    },
    async upsertMigratedSummary() {
      throw new Error("Unused");
    },
    async deleteForUser() {
      return false;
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
    summaryRepository,
    usageService: new UsageService(usageRepo),
    storage,
    verifySession: async () => ({
      id: activeAuthId,
      email: `${activeAuthId}@example.com`,
      displayName: "Counsel",
    }),
  };

  return { deps, summaries, usageEvents, chunkRepository };
}

describe("Phase 3.4 – FILAC Generation Engine", () => {
  it("maps historical IRAC summaries (analysis -> application) without mutating historical data", () => {
    const legacy: SummaryRecord = {
      id: "legacy-1",
      userId: "user-1",
      documentId: null,
      jobId: null,
      legacyFirestoreId: "fs-123",
      facts: "Legacy facts.",
      issues: "Legacy issues.",
      law: "Legacy law.",
      analysis: "Legacy analysis text.",
      conclusion: "Legacy conclusion.",
      createdAt: new Date("2025-01-01T00:00:00Z"),
      updatedAt: new Date("2025-01-01T00:00:00Z"),
    };

    const view = mapHistoricalSummaryToFilacView(legacy);
    expect(view.framework).toBe("FILAC");
    expect(view.historicalMappedFromIrac).toBe(true);
    expect(view.application).toBe("Legacy analysis text.");
  });

  it("rejects fabricated citations, unknown findingIds, and counsel-as-court misattribution", () => {
    const consolidated = makeSampleConsolidated();

    const badLaw = validateAndGroundFilacSection({
      sectionKey: "LAW",
      consolidated,
      totalPageCount: 3,
      llmOutput: {
        summaryText: "Fabricated statute.",
        claims: [
          {
            claimId: "c1",
            statement: "Section 999 of Imaginary Act applies.",
            category: "STATUTES_AND_PROVISIONS",
            attribution: "COURT_OBSERVATION",
            confidence: "HIGH",
            findingIds: ["cf-does-not-exist"],
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(badLaw.valid).toBe(false);

    const misattributedApp = validateAndGroundFilacSection({
      sectionKey: "APPLICATION",
      consolidated,
      totalPageCount: 3,
      llmOutput: {
        summaryText: "Court held limitation began in 2018.",
        claims: [
          {
            claimId: "c2",
            statement: "Court held limitation began in 2018.",
            category: "COURT_REASONING",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds: ["cf-6"], // cf-6 is COUNSEL_ARGUMENT!
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(misattributedApp.valid).toBe(false);
  });

  it("preserves unresolved contradictions as CONFLICTED and flags cross-section warnings", () => {
    const consolidated = makeSampleConsolidated();
    consolidated.conflicts.push({
      conflictId: "conflict-1",
      topic: "Limitation start date",
      description: "Conflicting dates between party and court.",
      findingAId: "cf-6",
      findingBId: "cf-4",
      sourceLocations: [],
      resolutionStatus: "UNRESOLVED_CONFLICT",
    });
    consolidated.unresolvedQuestions.push("Whether interest is payable from 2022?");

    const app = validateAndGroundFilacSection({
      sectionKey: "APPLICATION",
      consolidated,
      totalPageCount: 3,
      llmOutput: {
        summaryText: "Limitation analysis.",
        claims: [
          {
            claimId: "a1",
            statement: "Time ran from 2020.",
            category: "COURT_REASONING",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds: ["cf-4"],
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(app.valid).toBe(true);
    expect(app.section.validationStatus).toBe("CONFLICTED");

    const consistency = validateFilacCrossSectionConsistency({
      facts: { ...app.section, key: "FACTS", title: "Facts", validationStatus: "VERIFIED" },
      issues: { ...app.section, key: "ISSUES", title: "Issues", validationStatus: "VERIFIED" },
      law: { ...app.section, key: "LAW", title: "Law", validationStatus: "VERIFIED" },
      application: app.section,
      conclusion: { ...app.section, key: "CONCLUSION", title: "Conclusion", validationStatus: "VERIFIED" },
      consolidated,
    });
    expect(consistency.consistent).toBe(false);
    expect(consistency.overallValidationStatus).toBe("CONFLICTED");
  });

  it("generates versioned FILAC, recovers from partial failure using checkpoints, enforces idempotency and security", async () => {
    const { deps, summaries, usageEvents, chunkRepository } =
      createFilacHarness("auth-user-1");

    const doc = await deps.documentRepository.create({
      id: "doc-f-1",
      userId: "user-1",
      fileName: "appeal.pdf",
      mimeType: "application/pdf",
      byteSize: 2048,
      sha256Hash: "hash-f1",
      storagePath: "user-1/documents/doc-f-1/appeal.pdf",
      pageCount: 3,
      extractedText: "Extracted judgment text.",
    });

    await chunkRepository.createMany([
      {
        documentId: doc.id,
        userId: "user-1",
        chunkIndex: 0,
        pageNumber: 1,
        content: "Suit filed on 10 Jan 2022.",
        metadata: {
          phase33Consolidated: makeSampleConsolidated(doc.id),
        },
      },
    ]);

    let failApplicationOnce = true;
    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      embedTexts: vi.fn(),
      generateStructured: vi.fn(async ({ userPrompt }) => {
        if (userPrompt.includes("Target FILAC Section: APPLICATION") && failApplicationOnce) {
          failApplicationOnce = false;
          throw new Error("Transient failure in APPLICATION");
        }

        const sectionMatch = userPrompt.match(/Target FILAC Section: (\w+)/);
        const sec = sectionMatch?.[1] ?? "FACTS";
        const mapping: Record<string, { fid: string; cat: string; attr: string }> = {
          FACTS: { fid: "cf-1", cat: "FACTS", attr: "PROCEDURAL_RECORD" },
          ISSUES: { fid: "cf-2", cat: "LEGAL_ISSUES", attr: "COURT_OBSERVATION" },
          LAW: { fid: "cf-3", cat: "STATUTES_AND_PROVISIONS", attr: "COURT_OBSERVATION" },
          APPLICATION: { fid: "cf-4", cat: "COURT_REASONING", attr: "JUDICIAL_FINDING" },
          CONCLUSION: { fid: "cf-5", cat: "INTERIM_OR_FINAL_DECISIONS", attr: "JUDICIAL_FINDING" },
        };
        const m = mapping[sec]!;
        return {
          data: {
            summaryText: `${sec} summary grounded in evidence.`,
            claims: [
              {
                claimId: `${sec.toLowerCase()}-1`,
                statement: `${sec} grounded claim.`,
                category: m.cat,
                attribution: m.attr,
                confidence: "HIGH",
                findingIds: [m.fid],
              },
            ],
            missingEvidenceNotes: [],
          } as never,
          provider: "groq" as const,
          modelName: "gemini-3.5-flash-lite",
          usage: { tokensIn: 150, tokensOut: 60 },
          durationMs: 12,
        };
      }),
    };

    const service = new FilacGenerationService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      summaryRepository: deps.summaryRepository!,
      usageService: deps.usageService,
    });

    // 1. Partial failure on APPLICATION saves checkpoints for FACTS, ISSUES, LAW
    await expect(
      service.generateFilacSummary({
        documentId: doc.id,
        userId: "user-1",
        providerAdapter: provider,
      })
    ).rejects.toThrow("Transient failure in APPLICATION");
    expect(usageEvents).toHaveLength(3);

    // 2. Retry reuses FACTS, ISSUES, LAW checkpoints and only calls LLM for APPLICATION & CONCLUSION
    const generated = await service.generateFilacSummary({
      documentId: doc.id,
      userId: "user-1",
      providerAdapter: provider,
    });
    expect(generated.deduplicated).toBe(false);
    expect(generated.payload.generationMetrics.modelCalls).toBe(2);
    expect(FilacSummaryPayloadSchema.safeParse(generated.payload).success).toBe(true);
    expect(summaries.size).toBe(1);
    expect(Array.from(summaries.values())[0].analysis).toContain("APPLICATION summary");

    // 3. Idempotent repeat call
    const repeat = await service.generateFilacSummary({
      documentId: doc.id,
      userId: "user-1",
      providerAdapter: provider,
    });
    expect(repeat.deduplicated).toBe(true);

    // 4. API endpoints: GET full, section, evidence, status, versions & security
    const getFull = await handleGetFilacById(
      new NextRequest("http://localhost/api/documents/doc-f-1/filac", {
        headers: { authorization: "Bearer u1" },
      }),
      doc.id,
      deps
    );
    expect(getFull.status).toBe(200);

    const getApp = await handleGetFilacById(
      new NextRequest("http://localhost/api/documents/doc-f-1/filac?section=APPLICATION", {
        headers: { authorization: "Bearer u1" },
      }),
      doc.id,
      deps
    );
    expect(getApp.status).toBe(200);

    const getEvidence = await handleGetFilacById(
      new NextRequest("http://localhost/api/documents/doc-f-1/filac?view=evidence", {
        headers: { authorization: "Bearer u1" },
      }),
      doc.id,
      deps
    );
    expect(getEvidence.status).toBe(200);
    const evBody = await getEvidence.json();
    expect(evBody.evidence.length).toBeGreaterThanOrEqual(5);

    const unauth = await handleGenerateFilacById(
      new NextRequest("http://localhost/api/documents/doc-f-1/filac", { method: "POST" }),
      doc.id,
      {
        ...deps,
        verifySession: async () => {
          throw new AuthenticationError("Unauthorized");
        },
      }
    );
    expect(unauth.status).toBe(401);

    const { deps: user2Deps } = createFilacHarness("auth-user-2");
    user2Deps.documentRepository = deps.documentRepository;
    user2Deps.jobRepository = deps.jobRepository;
    user2Deps.chunkRepository = deps.chunkRepository;
    user2Deps.summaryRepository = deps.summaryRepository;
    const crossGet = await handleGetFilacById(
      new NextRequest("http://localhost/api/documents/doc-f-1/filac", {
        headers: { authorization: "Bearer u2" },
      }),
      doc.id,
      user2Deps
    );
    expect(crossGet.status).toBe(404);
  });
});
