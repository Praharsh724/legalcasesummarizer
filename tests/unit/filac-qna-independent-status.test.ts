import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { DocumentList } from "@/components/document-list";
import {
  handleGetFilacById,
  handleListDocuments,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { deriveIndependentWorkflowStatuses } from "@/lib/jobs/durable-qa-runner";
import type {
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
  SummaryRepository,
  UserRepository,
} from "@/lib/repositories/types";
import {
  deriveDocumentCardStatus,
  formatFilacStatusLabel,
  formatQaStatusLabel,
} from "@/lib/ui/processing-presentation";

function makeCompletedFilacPayload(documentId: string) {
  const sec = (key: "FACTS" | "ISSUES" | "LAW" | "APPLICATION" | "CONCLUSION", title: string) => ({
    key,
    title,
    summaryText: `${title} legal analysis.`,
    claims: [],
    validationStatus: "VERIFIED" as const,
    missingEvidenceNotes: [],
  });
  return {
    summaryId: "sum-1",
    documentId,
    status: "COMPLETED" as const,
    isProvisional: false,
    overallValidationStatus: "VERIFIED" as const,
    caseMetadata: {
      caseTitle: "Independent Status Test Case",
      courtName: "High Court",
      caseNumber: "CA-2026",
      judgmentDate: "2026-12-29",
      summaryVersion: "3.4.0-v1",
      sourceDocumentId: documentId,
      targetWordCount: 500,
      generatedAt: "2026-12-29T00:00:00.000Z",
    },
    facts: sec("FACTS", "Facts"),
    issues: sec("ISSUES", "Issues"),
    law: sec("LAW", "Law"),
    application: sec("APPLICATION", "Application"),
    conclusion: sec("CONCLUSION", "Conclusion"),
    allClaims: [],
    unresolvedContradictions: [],
    coverageNotes: [],
  };
}

function buildRouteDeps(params: {
  qaStatus: string;
  jobStatus: string;
  hasFinalFilac: boolean;
}): DocumentsRouteDeps {
  const ownerId = "user-1";
  const docId = "doc-50";
  const completedFilac = makeCompletedFilacPayload(docId);

  const meta: Record<string, unknown> = {
    phase34FilacSummaries: params.hasFinalFilac ? [completedFilac] : [],
    phase35QaState: { status: params.qaStatus, errorMessage: null, updatedAt: "2026-12-29T00:00:00.000Z" },
    phase33JobState: {
      totalSegments: 10,
      completedSegments: params.hasFinalFilac ? 10 : 4,
      failedSegments: 0,
      status: params.jobStatus,
    },
  };

  const docRepo: DocumentRepository = {
    create: vi.fn(),
    findByIdForUser: vi.fn(async (id, uid) =>
      id === docId && uid === ownerId
        ? {
            id: docId,
            userId: ownerId,
            fileName: "LegalAssist_Synthetic_Judgment_50_Pages.pdf",
            mimeType: "application/pdf",
            byteSize: 116900,
            sha256Hash: "hash-50",
            storagePath: "user-1/doc-50.pdf",
            pageCount: 50,
            extractedText: "Legal text",
            createdAt: new Date("2026-12-29T00:00:00Z"),
            updatedAt: new Date("2026-12-29T00:00:00Z"),
          }
        : null
    ),
    findByHashForUser: vi.fn(),
    listByUser: vi.fn(async () => ({
      items: [
        {
          id: docId,
          userId: ownerId,
          fileName: "LegalAssist_Synthetic_Judgment_50_Pages.pdf",
          mimeType: "application/pdf",
          byteSize: 116900,
          sha256Hash: "hash-50",
          storagePath: "user-1/doc-50.pdf",
          pageCount: 50,
          extractedText: "Legal text",
          createdAt: new Date("2026-12-29T00:00:00Z"),
          updatedAt: new Date("2026-12-29T00:00:00Z"),
        },
      ],
      nextCursor: null,
    })),
    updateExtractionForUser: vi.fn(),
    deleteForUser: vi.fn(),
  };

  const jobRepo: SummarizationJobRepository = {
    create: vi.fn(),
    findByIdForUser: vi.fn(),
    findLatestByDocumentForUser: vi.fn(async () => ({
      id: "job-1",
      userId: ownerId,
      documentId: docId,
      status: params.jobStatus as "COMPLETED" | "FAILED" | "PROCESSING" | "QUEUED",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: 500,
      errorMessage: params.jobStatus === "FAILED" ? "Q&A or segment error" : null,
      startedAt: new Date(),
      completedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
    updateStatusForUser: vi.fn(),
  };

  const chunkRepo: DocumentChunkRepository = {
    createMany: vi.fn(async () => 0),
    updateChunkEmbedding: vi.fn(async () => {}),
    markChunkEmbeddingFailed: vi.fn(async () => {}),
    deleteByDocumentForUser: vi.fn(async () => 0),
    listByDocumentForUser: vi.fn(async () => [
      {
        id: "chunk-0",
        documentId: docId,
        userId: ownerId,
        chunkIndex: 0,
        pageNumber: 1,
        content: "Segment 0",
        tokenCount: 100,
        embeddingStatus: "READY" as const,
        embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
        embeddingDimensions: 768,
        metadata: meta,
        createdAt: new Date(),
      },
    ]),
    listAllByDocumentForUser: vi.fn(async () => [
      {
        id: "chunk-0",
        documentId: docId,
        userId: ownerId,
        chunkIndex: 0,
        pageNumber: 1,
        content: "Segment 0",
        tokenCount: 100,
        embeddingStatus: "READY" as const,
        embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
        embeddingDimensions: 768,
        metadata: meta,
        createdAt: new Date(),
      },
    ]),
    updateChunkMetadataForUser: vi.fn(),
    similaritySearch: vi.fn(async () => []),
  };

  const summaryRepo: SummaryRepository = {
    create: vi.fn(),
    findByIdForUser: vi.fn(),
    listByUserId: vi.fn(async () => []),
    upsertMigratedSummary: vi.fn(),
    listByUser: vi.fn(async () => ({
      items: params.hasFinalFilac
        ? [
            {
              id: "sum-1",
              userId: ownerId,
              documentId: docId,
              jobId: "job-1",
              legacyFirestoreId: null,
              facts: "Facts",
              issues: "Issues",
              law: "Law",
              analysis: "Application",
              conclusion: "Conclusion",
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ]
        : [],
      nextCursor: null,
    })),
    deleteForUser: vi.fn(),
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
  };
}

describe("Independent FILAC and Q&A Status Management", () => {
  it("1-6. keeps FILAC COMPLETED across all Q&A states (PENDING, QUEUED, INDEXING, VALIDATING, READY, FAILED)", () => {
    const qaStates = [
      { qa: "PENDING", expectedQaLabel: "Waiting to start" },
      { qa: "QUEUED", expectedQaLabel: "Waiting to start" },
      { qa: "INDEXING", expectedQaLabel: "In progress" },
      { qa: "VALIDATING", expectedQaLabel: "Almost ready" },
      { qa: "READY", expectedQaLabel: "Ready" },
      { qa: "FAILED", expectedQaLabel: "Unable to complete" },
    ] as const;

    for (const { qa, expectedQaLabel } of qaStates) {
      const derived = deriveIndependentWorkflowStatuses({
        meta: {
          phase34FilacSummaries: [{ status: "COMPLETED" }],
          phase35QaState: { status: qa },
        },
        jobStatus: qa === "FAILED" ? "FAILED" : "COMPLETED",
        hasSummary: true,
      });

      expect(derived.filacStatus).toBe("COMPLETED");
      expect(derived.qaStatus).toBe(qa);
      expect(formatFilacStatusLabel(derived.filacStatus)).toBe("Completed");
      expect(formatQaStatusLabel(derived.qaStatus)).toBe(expectedQaLabel);

      const card = deriveDocumentCardStatus({
        filacStatus: derived.filacStatus,
        qaStatus: derived.qaStatus,
        hasSummary: true,
      });
      expect(card.documentLabel).toBe("Completed");
      expect(card.documentTone).toBe("success");
      expect(card.filacLabel).toBe("Completed");
      expect(card.qaLabel).toBe(expectedQaLabel);
    }
  });

  it("7-8. handles FILAC PROCESSING + Q&A PENDING and FILAC FAILED + Q&A PENDING independently", () => {
    const proc = deriveIndependentWorkflowStatuses({
      meta: { phase33JobState: { status: "PROCESSING" } },
      jobStatus: "PROCESSING",
      hasSummary: false,
    });
    expect(proc.filacStatus).toBe("PROCESSING");
    expect(proc.qaStatus).toBe("PENDING");
    expect(formatFilacStatusLabel(proc.filacStatus)).toBe("Processing");
    expect(formatQaStatusLabel(proc.qaStatus)).toBe("Waiting to start");

    const failed = deriveIndependentWorkflowStatuses({
      meta: { phase33JobState: { status: "FAILED" } },
      jobStatus: "FAILED",
      hasSummary: false,
    });
    expect(failed.filacStatus).toBe("FAILED");
    expect(failed.qaStatus).toBe("PENDING");
    expect(formatFilacStatusLabel(failed.filacStatus)).toBe("Unable to complete");
    expect(formatQaStatusLabel(failed.qaStatus)).toBe("Waiting to start");
  });

  it("9-12. keeps document list and saved FILAC COMPLETED & accessible across refresh/restart even when Q&A fails or is pending", async () => {
    for (const qaStatus of ["PENDING", "FAILED"] as const) {
      const deps = buildRouteDeps({
        qaStatus,
        jobStatus: qaStatus === "FAILED" ? "FAILED" : "COMPLETED",
        hasFinalFilac: true,
      });

      const listRes = await handleListDocuments(
        new NextRequest("http://localhost/api/documents", { method: "GET" }),
        deps
      );
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        items: Array<{
          id: string;
          fileName: string;
          byteSize: number;
          pageCount: number;
          createdAt: string;
          processingStatus: string | null;
          filacStatus: string;
          qaStatus: string;
          hasSummary: boolean;
        }>;
      };
      expect(listBody.items[0]?.filacStatus).toBe("COMPLETED");
      expect(listBody.items[0]?.qaStatus).toBe(qaStatus);
      expect(listBody.items[0]?.processingStatus).toBe("COMPLETED");

      // Render DocumentList card and ensure no failure badge appears for completed FILAC
      const html = renderToStaticMarkup(
        React.createElement(DocumentList, {
          documents: listBody.items,
          isLoading: false,
          error: null,
          onSelectDocument: vi.fn(),
        })
      );
      expect(html).toContain("Completed");
      expect(html).toContain("Legal Summary: Completed");
      expect(html).toContain(
        `Case-Based Q&amp;A: ${qaStatus === "PENDING" ? "Waiting to start" : "Unable to complete"}`
      );
      expect(html).not.toContain(">Failed<");

      // Saved FILAC remains accessible via GET /api/documents/[id]/filac without creating a new job
      const filacRes = await handleGetFilacById(
        new NextRequest("http://localhost/api/documents/doc-50/filac", { method: "GET" }),
        "doc-50",
        deps
      );
      expect(filacRes.status).toBe(200);
      const filacBody = (await filacRes.json()) as {
        filacStatus: string;
        qaStatus: string;
        provisional: boolean;
        filac?: { status: string };
      };
      expect(filacBody.filacStatus).toBe("COMPLETED");
      expect(filacBody.qaStatus).toBe(qaStatus);
      expect(filacBody.provisional).toBe(false);
      expect(filacBody.filac?.status).toBe("COMPLETED");
      expect(deps.jobRepository.create).not.toHaveBeenCalled();
    }
  });
});
