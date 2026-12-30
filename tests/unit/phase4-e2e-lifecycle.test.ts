import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { DocumentIngestionService } from "@/lib/services/document-ingestion.service";
import { DocumentExtractionService } from "@/lib/services/document-extraction.service";
import { HierarchicalAnalysisService } from "@/lib/services/hierarchical-analysis.service";
import { FilacGenerationService } from "@/lib/services/filac-generation.service";
import { HybridIndexingService } from "@/lib/services/hybrid-indexing.service";
import { HybridQaService } from "@/lib/services/hybrid-qa.service";
import {
  handleDeleteDocumentById,
  handleDocumentRagQueryById,
  handleGetDocumentIndexStatusById,
  handleGetFilacById,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { UsageService } from "@/lib/services/usage.service";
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
  SimilarChunkMatch,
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

function buildValidPdf(lines: string[]): Buffer {
  const streamLines = ["BT", "/F1 12 Tf"];
  let y = 740;
  for (const l of lines) {
    const esc = l.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    streamLines.push(`1 0 0 1 72 ${y} Tm (${esc}) Tj`);
    y -= 28;
  }
  streamLines.push("ET");
  const stream = streamLines.join("\n");
  const objs = [
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`,
    `2 0 obj\n<< /Type /Pages /Kids [4 0 R] /Count 1 >>\nendobj\n`,
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`,
    `4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>\nendobj\n`,
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let pdf = "%PDF-1.4\n";
  const offs = [0];
  for (const o of objs) {
    offs.push(Buffer.byteLength(pdf, "latin1"));
    pdf += o;
  }
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offs[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function unitVec(seed = 1): number[] {
  const vec = new Array(768).fill(0);
  vec[0] = seed;
  return vec;
}

function createE2EHarness(activeAuthId = "auth-u1") {
  const users = new Map<string, UserRecord>([
    [
      "u1",
      {
        id: "u1",
        supabaseAuthId: "auth-u1",
        firebaseUid: null,
        email: "u1@example.com",
        displayName: "U1",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
    [
      "u2",
      {
        id: "u2",
        supabaseAuthId: "auth-u2",
        firebaseUid: null,
        email: "u2@example.com",
        displayName: "U2",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
  ]);
  const docs = new Map<string, DocumentRecord>();
  const jobs = new Map<string, SummarizationJobRecord>();
  const chunks = new Map<string, DocumentChunkRecord[]>();
  const summaries = new Map<string, SummaryRecord>();
  const storageObjects = new Map<string, Buffer>();
  const usageEvents: UsageEventRecord[] = [];

  const userRepository: UserRepository = {
    async findById(id) {
      return users.get(id) ?? null;
    },
    async findBySupabaseAuthId(authId) {
      return Array.from(users.values()).find((u) => u.supabaseAuthId === authId) ?? null;
    },
    async upsertBySupabaseAuthId(input) {
      return (await this.findBySupabaseAuthId(input.supabaseAuthId)) ?? users.get("u1")!;
    },
  };

  const documentRepository: DocumentRepository = {
    async findByIdForUser(id, userId) {
      const d = docs.get(id);
      return d && d.userId === userId ? d : null;
    },
    async findByHashForUser(sha256Hash, userId) {
      return (
        Array.from(docs.values()).find(
          (d) => d.sha256Hash === sha256Hash && d.userId === userId
        ) ?? null
      );
    },
    async listByUser({ userId }) {
      return {
        items: Array.from(docs.values()).filter((d) => d.userId === userId),
        nextCursor: null,
      };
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
      const updated = {
        ...d,
        pageCount: params.pageCount,
        extractedText: params.extractedText,
        updatedAt: new Date(),
      };
      docs.set(d.id, updated);
      return updated;
    },
    async deleteForUser(id, userId) {
      const d = docs.get(id);
      if (!d || d.userId !== userId) return false;
      return docs.delete(id);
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
    async deleteByDocumentForUser(documentId, userId) {
      const list = chunks.get(documentId) ?? [];
      const rem = list.filter((c) => c.userId !== userId);
      chunks.set(documentId, rem);
      return list.length - rem.length;
    },
    async similaritySearch({ userId, documentIds, collectionType, filacSection, topK = 5 }) {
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
            similarity: collectionType === "FILAC_KNOWLEDGE" ? 0.88 : 0.82,
          });
        }
      }
      return results.slice(0, topK);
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
      return {
        items: Array.from(summaries.values()).filter((s) => s.userId === userId),
        nextCursor: null,
      };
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
    uploadPrivateBuffer: vi.fn(async ({ storagePath, buffer }) => {
      storageObjects.set(storagePath, buffer);
    }),
    downloadPrivateBuffer: vi.fn(async (storagePath) => {
      const b = storageObjects.get(storagePath);
      if (!b) throw new Error("Not found");
      return b;
    }),
    getSignedDownloadUrl: vi.fn(async ({ storagePath }) => `https://example.test/${storagePath}`),
    deleteObject: vi.fn(async (storagePath) => {
      storageObjects.delete(storagePath);
    }),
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

  return { deps, docs, jobs, chunks, summaries, storageObjects };
}

describe("Phase 4 – End-to-End Lifecycle & Reliability Verification", () => {
  it("executes Scenarios 1–7 end-to-end: upload -> extract -> analyze -> FILAC -> index -> Q&A -> isolation -> OCR_REQUIRED -> safe delete", async () => {
    const { deps, docs, jobs } = createE2EHarness("auth-u1");

    const pdfBuffer = buildValidPdf([
      "IN THE SUPREME COURT OF INDIA",
      "FACTS",
      "[1] Appellant filed Civil Appeal No. 42 of 2024 on 10 Jan 2024.",
      "ISSUES",
      "[2] Whether limitation bars the claim under Section 5.",
      "FINDINGS",
      "[3] Court held delay is condoned and appeal is allowed.",
    ]);

    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      embedTexts: vi.fn(async (texts: string[]) => ({
        embeddings: texts.map(() => unitVec(1)),
        provider: "groq" as const,
        modelName: "gemini-embedding-001",
        dimensions: 768,
        durationMs: 5,
      })),
      generateStructured: vi.fn(async ({ userPrompt }) => {
        if (userPrompt.includes("Segment ID:")) {
          return {
            data: {
              findings: [
                {
                  findingId: "f-1",
                  category: "FACTS",
                  attribution: "PROCEDURAL_RECORD",
                  statement: "Appellant filed Civil Appeal No. 42 of 2024.",
                  supportingPassage: "Appellant filed Civil Appeal No. 42 of 2024.",
                  pageNumber: 1,
                  paragraphNumber: 1,
                  sectionHeading: "FACTS",
                  sourceSegmentId: "seg-0",
                  confidence: "HIGH",
                  verificationStatus: "EXTRACTED_CANDIDATE",
                },
                {
                  findingId: "f-2",
                  category: "LEGAL_ISSUES",
                  attribution: "COURT_OBSERVATION",
                  statement: "Whether limitation bars the claim under Section 5.",
                  supportingPassage: "Whether limitation bars the claim under Section 5.",
                  pageNumber: 1,
                  paragraphNumber: 2,
                  sectionHeading: "ISSUES",
                  sourceSegmentId: "seg-0",
                  confidence: "HIGH",
                  verificationStatus: "EXTRACTED_CANDIDATE",
                },
                {
                  findingId: "f-3",
                  category: "STATUTES_AND_PROVISIONS",
                  attribution: "COURT_OBSERVATION",
                  statement: "Section 5 of the Limitation Act.",
                  supportingPassage: "under Section 5.",
                  pageNumber: 1,
                  paragraphNumber: 2,
                  sectionHeading: "ISSUES",
                  sourceSegmentId: "seg-0",
                  confidence: "HIGH",
                  verificationStatus: "EXTRACTED_CANDIDATE",
                },
                {
                  findingId: "f-4",
                  category: "COURT_REASONING",
                  attribution: "JUDICIAL_FINDING",
                  statement: "Delay is condoned under Section 5.",
                  supportingPassage: "Court held delay is condoned.",
                  pageNumber: 1,
                  paragraphNumber: 3,
                  sectionHeading: "FINDINGS",
                  sourceSegmentId: "seg-0",
                  confidence: "HIGH",
                  verificationStatus: "EXTRACTED_CANDIDATE",
                },
                {
                  findingId: "f-5",
                  category: "INTERIM_OR_FINAL_DECISIONS",
                  attribution: "JUDICIAL_FINDING",
                  statement: "Appeal is allowed.",
                  supportingPassage: "appeal is allowed.",
                  pageNumber: 1,
                  paragraphNumber: 3,
                  sectionHeading: "FINDINGS",
                  sourceSegmentId: "seg-0",
                  confidence: "HIGH",
                  verificationStatus: "EXTRACTED_CANDIDATE",
                },
              ],
              unresolvedQuestions: [],
              segmentSummary: "Appeal condonation and allowance.",
            } as never,
            provider: "groq" as const,
            modelName: "gemini-3.5-flash-lite",
            usage: { tokensIn: 100, tokensOut: 50 },
            durationMs: 10,
          };
        }

        if (userPrompt.includes("Target FILAC Section:")) {
          const sec = userPrompt.match(/Target FILAC Section: (\w+)/)?.[1] ?? "FACTS";
          const fidMap: Record<string, { fid: string; cat: string; attr: string }> = {
            FACTS: { fid: "cf-1", cat: "FACTS", attr: "PROCEDURAL_RECORD" },
            ISSUES: { fid: "cf-2", cat: "LEGAL_ISSUES", attr: "COURT_OBSERVATION" },
            LAW: { fid: "cf-3", cat: "STATUTES_AND_PROVISIONS", attr: "COURT_OBSERVATION" },
            APPLICATION: { fid: "cf-4", cat: "COURT_REASONING", attr: "JUDICIAL_FINDING" },
            CONCLUSION: { fid: "cf-5", cat: "INTERIM_OR_FINAL_DECISIONS", attr: "JUDICIAL_FINDING" },
          };
          const m = fidMap[sec]!;
          return {
            data: {
              summaryText: `${sec} summary.`,
              claims: [
                {
                  claimId: `${sec}-1`,
                  statement: `${sec} claim.`,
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
            usage: { tokensIn: 80, tokensOut: 30 },
            durationMs: 8,
          };
        }

        // Hybrid Q&A response
        return {
          data: {
            answer: "The appeal was allowed and delay was condoned under Section 5.",
            explanation: "Grounded in Page 1 Paragraph 3.",
            relevantFilacSections: ["CONCLUSION", "APPLICATION"],
            citedChunkIds: [`chunk-${docId}-100004`, `chunk-${docId}-0`],
            uncertaintyOrLimitations: "",
            hasConflictingPassages: false,
          } as never,
          provider: "groq" as const,
          modelName: "gemini-3.5-flash-lite",
          usage: { tokensIn: 120, tokensOut: 40 },
          durationMs: 10,
        };
      }),
    };

    // Scenario 1: Upload -> Extract -> Analyze -> FILAC -> Index
    const ingestion = new DocumentIngestionService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      storage: deps.storage,
    });
    const ingested = await ingestion.ingestPdf({
      userId: "u1",
      buffer: pdfBuffer,
      fileName: "appeal.pdf",
      declaredMimeType: "application/pdf",
    });
    const docId = ingested.document.id;

    // Scenario 6 (Duplicate upload): deduplicates cleanly
    const dupUpload = await ingestion.ingestPdf({
      userId: "u1",
      buffer: pdfBuffer,
      fileName: "appeal.pdf",
      declaredMimeType: "application/pdf",
    });
    expect(dupUpload.deduplicated).toBe(true);

    const extractor = new DocumentExtractionService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      storage: deps.storage,
    });
    const extracted = await extractor.extractDocument({ documentId: docId, userId: "u1" });
    expect(extracted.status).toBe("COMPLETED");

    const analyzer = new HierarchicalAnalysisService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      usageService: deps.usageService,
    });
    const analyzed = await analyzer.analyzeDocument({
      documentId: docId,
      userId: "u1",
      providerAdapter: provider,
    });
    expect(analyzed.status).toBe("COMPLETED");

    const filacSvc = new FilacGenerationService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      summaryRepository: deps.summaryRepository!,
      usageService: deps.usageService,
    });
    const filac = await filacSvc.generateFilacSummary({
      documentId: docId,
      userId: "u1",
      providerAdapter: provider,
    });
    expect(filac.payload.status).toBe("COMPLETED");

    // Scenario 6 (Duplicate FILAC): deduplicated
    const dupFilac = await filacSvc.generateFilacSummary({
      documentId: docId,
      userId: "u1",
      providerAdapter: provider,
    });
    expect(dupFilac.deduplicated).toBe(true);

    const indexer = new HybridIndexingService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      usageService: deps.usageService,
    });
    const indexed = await indexer.indexDocument({
      documentId: docId,
      userId: "u1",
      providerAdapter: provider,
    });
    expect(indexed.status).toBe("COMPLETED");

    // Scenario 2: Evidence-grounded Q&A
    const qaSvc = new HybridQaService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      usageService: deps.usageService,
    });
    const ans = await qaSvc.askQuestion({
      userId: "u1",
      documentId: docId,
      question: "What was the outcome of the appeal?",
      providerAdapter: provider,
    });
    expect(ans.verificationStatus).toBe("VERIFIED");
    expect(ans.citations.length).toBeGreaterThanOrEqual(1);
    expect(ans.citations[0].pageNumber).toBe(1);

    // Scenario 3: Insufficient evidence (no matching chunks for unrelated docId)
    const emptyAns = await qaSvc.askQuestion({
      userId: "u1",
      question: "What was the tax penalty?",
      providerAdapter: provider,
      minSimilarity: 0.99,
    });
    expect(emptyAns.verificationStatus).toBe("INSUFFICIENT_EVIDENCE");

    // Scenario 4: Cross-user isolation (User 2 -> 404)
    const { deps: u2Deps } = createE2EHarness("auth-u2");
    u2Deps.documentRepository = deps.documentRepository;
    u2Deps.jobRepository = deps.jobRepository;
    u2Deps.chunkRepository = deps.chunkRepository;
    u2Deps.summaryRepository = deps.summaryRepository;

    expect(
      (
        await handleGetFilacById(
          new NextRequest(`http://localhost/api/documents/${docId}/filac`),
          docId,
          u2Deps
        )
      ).status
    ).toBe(404);
    expect(
      (
        await handleGetDocumentIndexStatusById(
          new NextRequest(`http://localhost/api/documents/${docId}/index`),
          docId,
          u2Deps
        )
      ).status
    ).toBe(404);
    expect(
      (
        await handleDocumentRagQueryById(
          new NextRequest(`http://localhost/api/documents/${docId}/rag/query`, {
            method: "POST",
            body: JSON.stringify({ question: "Outcome?" }),
          }),
          docId,
          u2Deps
        )
      ).status
    ).toBe(404);

    // Scenario 7: Scanned PDF -> OCR_REQUIRED & blocked from indexing
    const scannedPdf = buildValidPdf([]);
    const scannedIngest = await ingestion.ingestPdf({
      userId: "u1",
      buffer: scannedPdf,
      fileName: "scanned.pdf",
      declaredMimeType: "application/pdf",
    });
    const scannedExtract = await extractor.extractDocument({
      documentId: scannedIngest.document.id,
      userId: "u1",
    });
    expect(scannedExtract.ocrRequired).toBe(true);
    expect(
      Array.from(jobs.values()).some((j) => j.errorMessage?.startsWith("OCR_REQUIRED"))
    ).toBe(true);
    await expect(
      indexer.indexDocument({
        documentId: scannedIngest.document.id,
        userId: "u1",
        providerAdapter: provider,
      })
    ).rejects.toMatchObject({ code: "OCR_REQUIRED_BLOCKED" });

    // Safe delete: if Storage delete fails, DB record is preserved for retry
    deps.storage.deleteObject = vi.fn(async () => {
      throw new Error("Transient storage delete error");
    });
    const failedDel = await handleDeleteDocumentById(
      new NextRequest(`http://localhost/api/documents/${docId}`, { method: "DELETE" }),
      docId,
      deps
    );
    expect(failedDel.status).toBe(500);
    expect(docs.get(docId)).toBeDefined();
  });
});
