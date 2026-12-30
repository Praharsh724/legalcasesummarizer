import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  extractPdfDetailed,
  PdfExtractionError,
} from "@/lib/documents/pdf-extractor";
import {
  normalizeLegalPages,
  normalizeLegalText,
} from "@/lib/documents/normalizer";
import { detectLegalStructure } from "@/lib/documents/structure-detector";
import { buildSourceProvenance } from "@/lib/documents/provenance";
import {
  DocumentExtractionService,
  ExtractionServiceError,
} from "@/lib/services/document-extraction.service";
import {
  handleExtractDocumentById,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { AuthenticationError } from "@/lib/auth/supabase-auth";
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
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";
import type { DocumentStorageAdapter } from "@/lib/storage/types";

/**
 * Builds a valid PDF 1.4 buffer with one or more pages containing lines of text.
 */
function buildTestPdf(pagesLines: string[][]): Buffer {
  const objects: string[] = [];
  // 1: Catalog, 2: Pages, 3: Font
  const pageCount = pagesLines.length;
  const pageObjNums: number[] = [];
  let nextObj = 4;

  const contentObjs: Array<{ num: number; body: string }> = [];
  for (let i = 0; i < pageCount; i += 1) {
    const pageNum = nextObj++;
    const contentNum = nextObj++;
    pageObjNums.push(pageNum);

    const lines = pagesLines[i];
    const streamLines = ["BT", "/F1 12 Tf"];
    let y = 740;
    for (const line of lines) {
      const escaped = line
        .replace(/\\/g, "\\\\")
        .replace(/\(/g, "\\(")
        .replace(/\)/g, "\\)");
      streamLines.push(`1 0 0 1 72 ${y} Tm (${escaped}) Tj`);
      y -= 28; // large enough y-delta for paragraph separation when blank lines exist
    }
    streamLines.push("ET");
    const stream = streamLines.join("\n");

    contentObjs.push({
      num: pageNum,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >>`,
    });
    contentObjs.push({
      num: contentNum,
      body: `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    });
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageCount} >>\nendobj\n`
  );
  objects.push(
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  );
  for (const obj of contentObjs) {
    objects.push(`${obj.num} 0 obj\n${obj.body}\nendobj\n`);
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += `0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function createHarness(activeAuthId = "auth-user-1") {
  const users = new Map<string, UserRecord>();
  const docs = new Map<string, DocumentRecord>();
  const jobs = new Map<string, SummarizationJobRecord>();
  const chunks = new Map<string, DocumentChunkRecord[]>();
  const storageObjects = new Map<string, Buffer>();

  const user1: UserRecord = {
    id: "user-1",
    supabaseAuthId: "auth-user-1",
    firebaseUid: null,
    email: "user1@example.com",
    displayName: "Counsel One",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const user2: UserRecord = {
    id: "user-2",
    supabaseAuthId: "auth-user-2",
    firebaseUid: null,
    email: "user2@example.com",
    displayName: "Counsel Two",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  users.set(user1.id, user1);
  users.set(user2.id, user2);

  const userRepository: UserRepository = {
    async findById(id) {
      return users.get(id) ?? null;
    },
    async findBySupabaseAuthId(authId) {
      return (
        Array.from(users.values()).find((u) => u.supabaseAuthId === authId) ??
        null
      );
    },
    async upsertBySupabaseAuthId(input) {
      const existing = await this.findBySupabaseAuthId(input.supabaseAuthId);
      if (existing) return existing;
      return user1;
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
      const items = Array.from(docs.values()).filter((d) => d.userId === userId);
      return { items, nextCursor: null };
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
      const updated: SummarizationJobRecord = {
        ...j,
        status: params.status,
        errorMessage:
          params.errorMessage !== undefined ? params.errorMessage : j.errorMessage,
        startedAt:
          params.startedAt !== undefined ? params.startedAt : j.startedAt,
        completedAt:
          params.completedAt !== undefined ? params.completedAt : j.completedAt,
        updatedAt: new Date(),
      };
      jobs.set(j.id, updated);
      return updated;
    },
    async listByUser({ userId }) {
      const items = Array.from(jobs.values()).filter((j) => j.userId === userId);
      return { items, nextCursor: null };
    },
  };

  const chunkRepository: DocumentChunkRepository = {
    async createMany(items: CreateDocumentChunkInput[]) {
      for (const item of items) {
        const list = chunks.get(item.documentId) ?? [];
        list.push({
          id: `chunk-${list.length + 1}`,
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
    async listByDocumentForUser(documentId, userId) {
      return (chunks.get(documentId) ?? []).filter((c) => c.userId === userId);
    },
    async deleteByDocumentForUser(documentId, userId) {
      const list = chunks.get(documentId) ?? [];
      const remaining = list.filter((c) => c.userId !== userId);
      const removed = list.length - remaining.length;
      chunks.set(documentId, remaining);
      return removed;
    },
    async similaritySearch() {
      return [];
    },
  };

  const storage: DocumentStorageAdapter = {
    isConfigured: () => true,
    uploadPrivateBuffer: vi.fn(async ({ storagePath, buffer }) => {
      storageObjects.set(storagePath, buffer);
    }),
    downloadPrivateBuffer: vi.fn(async (storagePath) => {
      const buf = storageObjects.get(storagePath);
      if (!buf) throw new Error("Object not found in storage");
      return buf;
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
    storage,
    verifySession: async () => ({
      id: activeAuthId,
      email: `${activeAuthId}@example.com`,
      displayName: "Counsel",
    }),
  };

  return { deps, docs, jobs, chunks, storageObjects };
}

describe("Phase 3.2 – PDF Extraction, Normalization, Structure & Provenance", () => {
  it("extracts valid single-page and multi-page legal judgments with page numbers", async () => {
    const pdfBuffer = buildTestPdf([
      [
        "IN THE SUPREME COURT OF INDIA",
        "Civil Appeal No. 1042 of 2024",
        "State of Maharashtra v. Rajesh Kumar",
        "FACTS",
        "[1] The appellant challenged the order under Section 302 of the Indian Penal Code.",
      ],
      [
        "ANALYSIS",
        "[2] Following Maneka Gandhi v. Union of India, AIR 1978 SC 597, due process applies.",
      ],
    ]);

    const result = await extractPdfDetailed(pdfBuffer);
    expect(result.pageCount).toBe(2);
    expect(result.emptyPageCount).toBe(0);
    expect(result.ocrRequired).toBe(false);
    expect(result.pages[0].pageNumber).toBe(1);
    expect(result.pages[1].pageNumber).toBe(2);
    expect(result.fullRawText).toContain("SUPREME COURT OF INDIA");
    expect(result.fullRawText).toContain("Maneka Gandhi v. Union of India");
  });

  it("rejects empty buffer, corrupted PDF, encrypted PDF, and page-limit violations", async () => {
    await expect(extractPdfDetailed(Buffer.alloc(0))).rejects.toMatchObject({
      code: "EMPTY_PDF",
    });

    await expect(
      extractPdfDetailed(Buffer.from("NOT_A_PDF_CONTENT"))
    ).rejects.toMatchObject({
      code: "CORRUPTED_PDF",
    });

    const encrypted = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\n%%EOF");
    await expect(extractPdfDetailed(encrypted)).rejects.toMatchObject({
      code: "ENCRYPTED_PDF",
    });

    const twoPage = buildTestPdf([["Page one text content here."], ["Page two text content here."]]);
    await expect(extractPdfDetailed(twoPage, { maxPages: 1 })).rejects.toMatchObject({
      code: "PAGE_LIMIT_EXCEEDED",
    });
  });

  it("supports cancellation via AbortSignal", async () => {
    const controller = new AbortController();
    controller.abort();
    const pdf = buildTestPdf([["Valid text"]]);
    await expect(
      extractPdfDetailed(pdf, { signal: controller.signal })
    ).rejects.toBeInstanceOf(PdfExtractionError);
  });

  it("detects empty pages and flags scanned PDFs as ocrRequired", async () => {
    const mixed = buildTestPdf([
      ["This page has sufficient extractable legal judgment text for analysis."],
      [],
    ]);
    const mixedRes = await extractPdfDetailed(mixed);
    expect(mixedRes.emptyPageCount).toBe(1);
    expect(mixedRes.pages[1].isEmptyPage).toBe(true);
    expect(mixedRes.ocrRequired).toBe(false);

    const scanned = buildTestPdf([[], []]);
    const scannedRes = await extractPdfDetailed(scanned);
    expect(scannedRes.emptyPageCount).toBe(2);
    expect(scannedRes.scannedPageCount).toBe(2);
    expect(scannedRes.ocrRequired).toBe(true);
  });

  it("normalizes whitespace and noise while preserving citations, statutes, headings, and original text", () => {
    const raw =
      "Page 1 of 5\r\n" +
      "FACTS\r\n\r\n\r\n" +
      "[1]   Under Section 302 of the Indian Penal Code, 1860\u0007 and 42 U.S.C. § 1983,  " +
      "the court cited (2020) 5 SCC 1 and 347 U.S. 483.\r\n" +
      "- 1 -";

    const res = normalizeLegalText(raw);
    expect(res.originalText).toBe(raw);
    expect(res.normalizedText).not.toContain("Page 1 of 5");
    expect(res.normalizedText).not.toContain("- 1 -");
    expect(res.normalizedText).not.toContain("\u0007");
    expect(res.normalizedText).toContain("FACTS");
    expect(res.normalizedText).toContain("Section 302 of the Indian Penal Code, 1860");
    expect(res.normalizedText).toContain("42 U.S.C. § 1983");
    expect(res.normalizedText).toContain("(2020) 5 SCC 1");
    expect(res.normalizedText).toContain("347 U.S. 483");
  });

  it("detects candidate legal structure and builds provenance without fabricating paragraph numbers", () => {
    const pages = normalizeLegalPages([
      {
        pageNumber: 1,
        rawText:
          "IN THE SUPREME COURT OF INDIA\nCivil Appeal No. 45 of 2023\n" +
          "Alpha Corp v. Beta Ltd\nDated: 15 March 2023\n\nFACTS\n\n" +
          "[1] Appellant filed suit under Section 9 of the Arbitration Act, 1996.\n\n" +
          "Unnumbered narrative paragraph without explicit number.",
        charCount: 250,
        isEmptyPage: false,
        isScannedPage: false,
      },
    ]);

    const structure = detectLegalStructure(pages.fullNormalizedText, pages.pages);
    expect(structure.courtName?.value).toContain("SUPREME COURT OF INDIA");
    expect(structure.courtName?.verified).toBe(false);
    expect(structure.caseNumber?.value).toContain("Civil Appeal No. 45 of 2023");
    expect(structure.statutoryReferences.length).toBeGreaterThan(0);

    const units = buildSourceProvenance({
      documentId: "doc-1",
      pages: pages.pages,
      structure,
    });

    expect(units.length).toBeGreaterThanOrEqual(2);
    expect(units.every((u) => u.documentId === "doc-1" && u.pageNumber === 1)).toBe(true);
    expect(units.map((u) => u.extractionOrder)).toEqual(units.map((_, i) => i));
    const numbered = units.find((u) => u.paragraphNumber === 1);
    const unnumbered = units.find((u) =>
      u.normalizedText.includes("Unnumbered narrative")
    );
    expect(numbered).toBeDefined();
    expect(unnumbered?.paragraphNumber).toBeNull();
  });

  it("enforces auth, cross-user isolation, duplicate protection, OCR-required failure, and job recovery", async () => {
    const { deps, docs, jobs, storageObjects } = createHarness("auth-user-1");
    const pdf = buildTestPdf([
      [
        "IN THE HIGH COURT OF DELHI",
        "Writ Petition (C) No. 900 of 2024",
        "FACTS",
        "[1] Petitioner challenges order under Article 226 of the Constitution.",
      ],
    ]);

    const doc = await deps.documentRepository.create({
      id: "doc-owned-1",
      userId: "user-1",
      fileName: "judgment.pdf",
      mimeType: "application/pdf",
      byteSize: pdf.length,
      sha256Hash: "hash-1",
      storagePath: "user-1/documents/doc-owned-1/judgment.pdf",
    });
    storageObjects.set(doc.storagePath, pdf);
    await deps.jobRepository.create({
      userId: "user-1",
      documentId: doc.id,
      aiProvider: "gemini",
      modelName: "gemini-3.5-flash-lite",
    });

    // Unauthenticated rejected (401)
    const unauthReq = new NextRequest("http://localhost/api/documents/doc-owned-1/extract", {
      method: "POST",
    });
    const unauthRes = await handleExtractDocumentById(unauthReq, doc.id, {
      ...deps,
      verifySession: async () => {
        throw new AuthenticationError("Authentication required.");
      },
    });
    expect(unauthRes.status).toBe(401);

    // Cross-user rejected (404)
    const { deps: user2Deps } = createHarness("auth-user-2");
    user2Deps.documentRepository = deps.documentRepository;
    user2Deps.jobRepository = deps.jobRepository;
    user2Deps.chunkRepository = deps.chunkRepository;
    user2Deps.storage = deps.storage;
    const crossReq = new NextRequest("http://localhost/api/documents/doc-owned-1/extract", {
      method: "POST",
      headers: { authorization: "Bearer token-user-2" },
    });
    const crossRes = await handleExtractDocumentById(crossReq, doc.id, user2Deps);
    expect(crossRes.status).toBe(404);

    // Authenticated extraction succeeds (200)
    const okReq = new NextRequest("http://localhost/api/documents/doc-owned-1/extract", {
      method: "POST",
      headers: { authorization: "Bearer token-user-1" },
    });
    const okRes = await handleExtractDocumentById(okReq, doc.id, deps);
    expect(okRes.status).toBe(200);
    const okBody = await okRes.json();
    expect(okBody.status).toBe("COMPLETED");
    expect(okBody.deduplicated).toBe(false);
    expect(docs.get(doc.id)?.pageCount).toBe(1);

    // Idempotent repeat call returns deduplicated: true
    const repeatRes = await handleExtractDocumentById(okReq, doc.id, deps);
    expect(repeatRes.status).toBe(200);
    const repeatBody = await repeatRes.json();
    expect(repeatBody.deduplicated).toBe(true);

    // Duplicate active processing rejected (409) & stale job recovered
    const service = new DocumentExtractionService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository!,
      storage: deps.storage,
    });
    const latestJob = Array.from(jobs.values())[0];
    latestJob.status = "PROCESSING";
    latestJob.startedAt = new Date();
    await expect(
      service.extractDocument({
        documentId: doc.id,
        userId: "user-1",
        forceReextract: true,
      })
    ).rejects.toBeInstanceOf(ExtractionServiceError);

    // Stale interrupted job (> 5 min ago) recovers cleanly
    latestJob.startedAt = new Date(Date.now() - 10 * 60 * 1000);
    const recovered = await service.extractDocument({
      documentId: doc.id,
      userId: "user-1",
      forceReextract: true,
    });
    expect(recovered.status).toBe("COMPLETED");

    // Scanned PDF marks job FAILED with OCR_REQUIRED and returns 422
    const scannedPdf = buildTestPdf([[]]);
    const scannedDoc = await deps.documentRepository.create({
      id: "doc-scanned-1",
      userId: "user-1",
      fileName: "scanned.pdf",
      mimeType: "application/pdf",
      byteSize: scannedPdf.length,
      sha256Hash: "hash-scanned",
      storagePath: "user-1/documents/doc-scanned-1/scanned.pdf",
    });
    storageObjects.set(scannedDoc.storagePath, scannedPdf);
    const scannedReq = new NextRequest(
      "http://localhost/api/documents/doc-scanned-1/extract",
      {
        method: "POST",
        headers: { authorization: "Bearer token-user-1" },
      }
    );
    const scannedRes = await handleExtractDocumentById(
      scannedReq,
      scannedDoc.id,
      deps
    );
    expect(scannedRes.status).toBe(422);
    const scannedBody = await scannedRes.json();
    expect(scannedBody.ocrRequired).toBe(true);
  });
});
