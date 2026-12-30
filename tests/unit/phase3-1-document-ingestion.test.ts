import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  handleDeleteDocumentById,
  handleGetDocumentById,
  handleListDocuments,
  handleUploadDocument,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { DocumentValidationError, validateDocumentBuffer } from "@/lib/documents/validation";
import type {
  CreateDocumentInput,
  CreateSummarizationJobInput,
  DocumentRecord,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
  UpsertUserBySupabaseAuthIdInput,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";
import { StorageError, type DocumentStorageAdapter } from "@/lib/storage/types";
import { buildSupabaseDocumentStoragePath } from "@/lib/storage/supabase-storage";

function makeInMemoryIngestionDeps(activeUid = "user-a-uuid") {
  const users = new Map<string, UserRecord>();
  const docs = new Map<string, DocumentRecord>();
  const jobs = new Map<string, SummarizationJobRecord>();
  const storageObjects = new Map<string, Buffer>();

  const userRepository: UserRepository = {
    async findById(id) {
      return users.get(id) ?? null;
    },
    async findBySupabaseAuthId(id) {
      return users.get(id) ?? null;
    },
    async upsertBySupabaseAuthId(input: UpsertUserBySupabaseAuthIdInput) {
      const now = new Date();
      const rec: UserRecord = {
        id: input.supabaseAuthId,
        supabaseAuthId: input.supabaseAuthId,
        firebaseUid: null,
        email: input.email,
        displayName: input.displayName ?? null,
        createdAt: now,
        updatedAt: now,
      };
      users.set(rec.id, rec);
      return rec;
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
    async listByUser({ userId, limit = 20 }) {
      const items = Array.from(docs.values())
        .filter((d) => d.userId === userId)
        .slice(0, limit);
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
      return (
        Array.from(jobs.values()).find(
          (j) => j.documentId === documentId && j.userId === userId
        ) ?? null
      );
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
    async updateStatusForUser() {
      return null;
    },
    async listByUser() {
      return { items: [], nextCursor: null };
    },
  };

  const storage: DocumentStorageAdapter = {
    isConfigured: () => true,
    uploadPrivateBuffer: vi.fn(async ({ storagePath, buffer }) => {
      storageObjects.set(storagePath, buffer);
    }),
    downloadPrivateBuffer: vi.fn(async (storagePath) => {
      const buf = storageObjects.get(storagePath);
      if (!buf) throw new Error("Not found");
      return buf;
    }),
    getSignedDownloadUrl: vi.fn(async ({ storagePath }) => {
      return `https://storage.example/${storagePath}?sig=shortlived`;
    }),
    deleteObject: vi.fn(async (storagePath) => {
      storageObjects.delete(storagePath);
    }),
  };

  const deps: DocumentsRouteDeps = {
    userRepository,
    documentRepository,
    jobRepository,
    storage,
    verifySession: async () => ({
      id: activeUid,
      email: `${activeUid}@example.com`,
      displayName: "Counsel",
    }),
  };

  return { deps, docs, jobs, storageObjects };
}

function makePdfRequest(fileName = "judgment.pdf", content = "%PDF-1.7\nCase content", mime = "application/pdf") {
  const formData = new FormData();
  const file = new File([Buffer.from(content, "utf8")], fileName, { type: mime });
  formData.append("file", file);
  return new NextRequest("http://localhost/api/documents", {
    method: "POST",
    headers: { Authorization: "Bearer valid-token" },
    body: formData,
  });
}

describe("Phase 3.1: Validation & Security", () => {
  it("builds user-scoped Supabase Storage paths and rejects oversized PDFs", () => {
    expect(
      buildSupabaseDocumentStoragePath({
        userId: "u-123",
        documentId: "d-456",
        fileName: "court brief.pdf",
      })
    ).toBe("u-123/documents/d-456/court_brief.pdf");

    expect(() =>
      validateDocumentBuffer({
        buffer: Buffer.from("%PDF-1.7\n1234567890", "utf8"),
        fileName: "huge.pdf",
        maxBytes: 10,
      })
    ).toThrow(/exceeds maximum/);
  });

  it("rejects path traversal, extension mismatch, and MIME mismatch", () => {
    const pdf = Buffer.from("%PDF-1.7\nHello", "utf8");
    expect(() =>
      validateDocumentBuffer({ buffer: pdf, fileName: "../secret.pdf" })
    ).toThrow(DocumentValidationError);
    expect(() =>
      validateDocumentBuffer({ buffer: pdf, fileName: "fake.exe" })
    ).toThrow(/extension/);
    expect(() =>
      validateDocumentBuffer({
        buffer: pdf,
        fileName: "ok.pdf",
        declaredMimeType: "text/plain",
      })
    ).toThrow(/MIME/);
  });

  it("rejects unauthenticated or invalid-token uploads with 401", async () => {
    const { deps } = makeInMemoryIngestionDeps();
    const badReq = new NextRequest("http://localhost/api/documents", {
      method: "POST",
      headers: { Authorization: "Basic bad" },
    });
    expect((await handleUploadDocument(badReq, deps)).status).toBe(401);
  });
});

describe("Phase 3.1: Ingestion, Idempotency, Ownership & Failure Cleanup", () => {
  it("uploads PDF, persists Document + QUEUED Job, and deduplicates repeat uploads", async () => {
    const { deps, docs, jobs, storageObjects } = makeInMemoryIngestionDeps("user-a");

    const res1 = await handleUploadDocument(makePdfRequest(), deps);
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as {
      document: { id: string };
      job: { status: string };
      deduplicated: boolean;
    };
    expect(body1.deduplicated).toBe(false);
    expect(body1.job.status).toBe("QUEUED");
    expect(docs.size).toBe(1);
    expect(jobs.size).toBe(1);
    expect(storageObjects.size).toBe(1);

    // Repeat upload of identical file must deduplicate without creating a second job or storage file
    const res2 = await handleUploadDocument(makePdfRequest(), deps);
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { deduplicated: boolean };
    expect(body2.deduplicated).toBe(true);
    expect(docs.size).toBe(1);
    expect(jobs.size).toBe(1);
    expect(storageObjects.size).toBe(1);
  });

  it("enforces cross-user document ownership on list, get, signed URL, and delete", async () => {
    const { deps, docs } = makeInMemoryIngestionDeps("user-a");
    const uploadRes = await handleUploadDocument(makePdfRequest(), deps);
    const { document } = (await uploadRes.json()) as { document: { id: string } };

    // User A can list and read with signed URL
    const listA = await handleListDocuments(
      new NextRequest("http://localhost/api/documents", {
        headers: { Authorization: "Bearer tok" },
      }),
      deps
    );
    expect(((await listA.json()) as { items: unknown[] }).items).toHaveLength(1);

    const getA = await handleGetDocumentById(
      new NextRequest(`http://localhost/api/documents/${document.id}?download=true`, {
        headers: { Authorization: "Bearer tok" },
      }),
      document.id,
      deps
    );
    expect(getA.status).toBe(200);
    expect(((await getA.json()) as { downloadUrl?: string }).downloadUrl).toContain("sig=shortlived");

    // Switch session to User B — must be denied (404)
    const userBDeps: DocumentsRouteDeps = {
      ...deps,
      verifySession: async () => ({ id: "user-b", email: "b@example.com" }),
    };
    expect(
      (
        await handleGetDocumentById(
          new NextRequest(`http://localhost/api/documents/${document.id}`, {
            headers: { Authorization: "Bearer tok" },
          }),
          document.id,
          userBDeps
        )
      ).status
    ).toBe(404);
    expect(
      (
        await handleDeleteDocumentById(
          new NextRequest(`http://localhost/api/documents/${document.id}`, {
            method: "DELETE",
            headers: { Authorization: "Bearer tok" },
          }),
          document.id,
          userBDeps
        )
      ).status
    ).toBe(404);
    expect(docs.size).toBe(1);
  });

  it("cleans up uploaded Storage file when DB persistence fails (partial failure compensation)", async () => {
    const { deps, storageObjects } = makeInMemoryIngestionDeps("user-a");
    deps.documentRepository.create = vi.fn().mockRejectedValue(new Error("DB write failed"));

    const res = await handleUploadDocument(makePdfRequest(), deps);
    expect(res.status).toBe(500);
    expect(deps.storage.deleteObject).toHaveBeenCalledTimes(1);
    expect(storageObjects.size).toBe(0);
  });

  it("returns 503 and creates no DB records when Firebase Storage is unconfigured", async () => {
    const { deps, docs, jobs } = makeInMemoryIngestionDeps("user-a");
    deps.storage.uploadPrivateBuffer = vi
      .fn()
      .mockRejectedValue(new StorageError("Storage not configured", "STORAGE_NOT_CONFIGURED", 503));

    const res = await handleUploadDocument(makePdfRequest(), deps);
    expect(res.status).toBe(503);
    expect(docs.size).toBe(0);
    expect(jobs.size).toBe(0);
  });
});
