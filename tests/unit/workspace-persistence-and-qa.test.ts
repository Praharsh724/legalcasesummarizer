import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { getActiveEmbeddingModel } from "@/lib/ai/config/ai-config";
import { handleGetFilacById } from "@/lib/api/documents-handler";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
  SummaryRepository,
  UserRepository,
} from "@/lib/repositories/types";
import { HybridQaService } from "@/lib/services/hybrid-qa.service";

const ACTIVE_MODEL = getActiveEmbeddingModel();

function buildWorkspaceDeps(options?: {
  ownerId?: string;
  withFinalFilac?: boolean;
  withProvisionalFilac?: boolean;
}) {
  const ownerId = options?.ownerId ?? "user-1";
  const finalPayload = options?.withFinalFilac
    ? {
        summaryId: "sum-1",
        jobId: "job-1",
        version: 1,
        schemaVersion: "3.4.0",
        status: "COMPLETED" as const,
        isProvisional: false,
        caseMetadata: {
          caseTitle: "Test Case",
          courtName: "Supreme Court",
          caseNumber: "CA 1/2026",
          judgmentDate: "2026-01-01",
          judges: ["Justice A"],
          parties: { petitioner: "A", respondent: "B" },
          documentId: "doc-ws",
          summaryVersion: "3.4.0-v1",
          generatedAt: "2026-01-01T00:00:00.000Z",
          sourceDocumentReference: "test.pdf",
        },
        facts: { key: "FACTS", title: "Facts", summaryText: "Persisted facts.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
        issues: { key: "ISSUES", title: "Issues", summaryText: "Persisted issues.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
        law: { key: "LAW", title: "Law", summaryText: "Persisted law.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
        application: { key: "APPLICATION", title: "Application", summaryText: "Persisted application.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
        conclusion: { key: "CONCLUSION", title: "Conclusion", summaryText: "Persisted conclusion.", claims: [], validationStatus: "VERIFIED", missingEvidenceNotes: [] },
        overallValidationStatus: "VERIFIED" as const,
        unresolvedContradictions: [],
        generationMetrics: {
          modelName: "openai/gpt-oss-120b",
          provider: "groq",
          modelCalls: 5,
          tokensIn: 500,
          tokensOut: 300,
          durationMs: 1000,
          retryCount: 0,
        },
      }
    : null;

  const provisionalPayload = options?.withProvisionalFilac
    ? {
        ...finalPayload,
        summaryId: "provisional-doc-ws",
        status: "PROVISIONAL" as const,
        isProvisional: true,
      }
    : null;

  const anchorChunk: DocumentChunkRecord = {
    id: "chunk-0",
    documentId: "doc-ws",
    userId: ownerId,
    chunkIndex: 0,
    pageNumber: 1,
    content: "Judgment text.",
    tokenCount: 10,
    metadata: {
      ...(finalPayload ? { phase34FilacSummaries: [finalPayload] } : {}),
      ...(provisionalPayload ? { phase34ProvisionalFilac: provisionalPayload } : {}),
    },
    embeddingModel: ACTIVE_MODEL,
    embeddingDimensions: 768,
    embeddingStatus: "READY",
    createdAt: new Date(),
  };

  const docRepo: DocumentRepository = {
    findByIdForUser: vi.fn(async (id, uid) =>
      id === "doc-ws" && uid === ownerId
        ? {
            id: "doc-ws",
            userId: ownerId,
            fileName: "test.pdf",
            mimeType: "application/pdf",
            byteSize: 1024,
            sha256Hash: "sha-ws",
            storagePath: `${ownerId}/documents/doc-ws/test.pdf`,
            status: "COMPLETED",
            extractedText: "Judgment text.",
            pageCount: 50,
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

  const jobCreate = vi.fn();
  const jobRepo: SummarizationJobRepository = {
    findByIdForUser: vi.fn(async () => null),
    findLatestByDocumentForUser: vi.fn(async () => null),
    create: jobCreate,
    updateStatusForUser: vi.fn(),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
  };

  const chunkRepo: DocumentChunkRepository = {
    createMany: vi.fn(async () => 0),
    updateChunkEmbedding: vi.fn(async () => {}),
    markChunkEmbeddingFailed: vi.fn(async () => {}),
    listByDocumentForUser: vi.fn(async () => [anchorChunk]),
    deleteByDocumentForUser: vi.fn(async () => 0),
    similaritySearch: vi.fn(async (p) => {
      if (p.userId !== ownerId) return [];
      return [
        {
          chunkId: p.collectionType === "FILAC_KNOWLEDGE" ? "filac-0" : "chunk-0",
          documentId: "doc-ws",
          fileName: "test.pdf",
          pageNumber: 12,
          chunkIndex: 0,
          content:
            p.collectionType === "FILAC_KNOWLEDGE"
              ? "[FILAC:LAW] Section 73 of the Contract Act governs damages."
              : "The Court held under Section 73 of the Contract Act that damages are recoverable.",
          metadata: {
            collectionType: p.collectionType ?? "ORIGINAL_EVIDENCE",
            paragraphNumber: 4,
          },
          similarity: 0.91,
        },
      ];
    }),
  };

  const summaryRepo: SummaryRepository = {
    findByIdForUser: vi.fn(async () => null),
    listByUserId: vi.fn(async () => []),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
    create: vi.fn(),
    upsertMigratedSummary: vi.fn(),
    deleteForUser: vi.fn(async () => true),
  };

  const userRepo: UserRepository = {
    findById: vi.fn(),
    findBySupabaseAuthId: vi.fn(),
    upsertBySupabaseAuthId: vi.fn(async () => ({
      id: ownerId,
      supabaseAuthId: "supa-1",
      firebaseUid: null,
      email: "user@example.com",
      displayName: "User",
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
  };

  return {
    jobCreate,
    deps: {
      userRepository: userRepo,
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
      summaryRepository: summaryRepo,
      storage: {
        isConfigured: () => true,
        uploadPrivateBuffer: vi.fn(),
        downloadPrivateBuffer: vi.fn(),
        getSignedDownloadUrl: vi.fn(),
        deleteObject: vi.fn(),
      },
      verifySession: vi.fn(async () => ({
        id: "supa-1",
        email: "user@example.com",
        displayName: "User",
      })),
    },
  };
}

describe("Persistent Workspace, FILAC Lifecycle & Q&A Reliability", () => {
  it("1-4. restores saved final FILAC on workspace reopen with zero new jobs or Groq calls", async () => {
    const { jobCreate, deps } = buildWorkspaceDeps({ withFinalFilac: true });
    const req = new NextRequest("http://localhost/api/documents/doc-ws/filac", {
      method: "GET",
    });

    const res = await handleGetFilacById(req, "doc-ws", deps);
    const body = (await res.json()) as {
      filac?: { summaryId: string; facts: { summaryText: string } };
      provisional?: boolean;
    };

    expect(res.status).toBe(200);
    expect(body.provisional).toBe(false);
    expect(body.filac?.summaryId).toBe("sum-1");
    expect(body.filac?.facts.summaryText).toBe("Persisted facts.");
    expect(jobCreate).not.toHaveBeenCalled();
  });

  it("5-7. restores saved provisional FILAC on workspace reopen without triggering reprocessing", async () => {
    const { jobCreate, deps } = buildWorkspaceDeps({
      withFinalFilac: false,
      withProvisionalFilac: true,
    });
    const req = new NextRequest("http://localhost/api/documents/doc-ws/filac", {
      method: "GET",
    });

    const res = await handleGetFilacById(req, "doc-ws", deps);
    const body = (await res.json()) as {
      filac?: { status: string };
      provisional?: boolean;
    };

    expect(res.status).toBe(200);
    expect(body.provisional).toBe(true);
    expect(body.filac?.status).toBe("PROVISIONAL");
    expect(jobCreate).not.toHaveBeenCalled();
  });

  it("8-11. answers Case-Based Q&A using Hybrid RAG after workspace reopen and handles empty retrieval gracefully", async () => {
    const { deps } = buildWorkspaceDeps({ withFinalFilac: true });
    const qaService = new HybridQaService({
      documentRepository: deps.documentRepository,
      jobRepository: deps.jobRepository,
      chunkRepository: deps.chunkRepository,
    });

    const provider = {
      name: "groq" as const,
      isAvailable: () => true,
      embedTexts: vi.fn(async (texts: string[]) => ({
        embeddings: texts.map(() => Array.from({ length: 768 }, () => 0.1)),
        provider: "groq" as const,
        modelName: ACTIVE_MODEL,
        dimensions: 768,
        durationMs: 5,
      })),
      generateStructured: vi.fn(async () => ({
        data: {
          answer: "Under Section 73 of the Contract Act, damages are recoverable (p.12).",
          explanation: "Supported by FILAC Law and Original Evidence.",
          citedChunkIds: ["filac-0", "chunk-0"],
          relevantFilacSections: ["LAW"],
          hasConflictingPassages: false,
          uncertaintyOrLimitations: "",
        },
        provider: "groq" as const,
        modelName: "openai/gpt-oss-120b",
        usage: { tokensIn: 200, tokensOut: 80 },
        durationMs: 25,
      })),
    };

    const answer = await qaService.askQuestion({
      userId: "user-1",
      documentId: "doc-ws",
      question: "What does the judgment hold regarding damages?",
      providerAdapter: provider,
    });

    expect(answer.answer).toContain("Section 73");
    expect(answer.citations.length).toBeGreaterThanOrEqual(1);
    expect(answer.citations[0]?.pageNumber).toBe(12);
    expect(answer.verificationStatus).toBe("VERIFIED");

    // Empty retrieval returns INSUFFICIENT_EVIDENCE without fabricating claims
    (deps.chunkRepository.similaritySearch as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    (deps.chunkRepository.similaritySearch as ReturnType<typeof vi.fn>).mockResolvedValueOnce([]);
    const emptyAnswer = await qaService.askQuestion({
      userId: "user-1",
      documentId: "doc-ws",
      question: "What is the tax rate mentioned?",
      providerAdapter: provider,
    });
    expect(emptyAnswer.verificationStatus).toBe("INSUFFICIENT_EVIDENCE");
  });
});
