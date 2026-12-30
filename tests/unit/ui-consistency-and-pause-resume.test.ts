import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DocumentList } from "@/components/document-list";
import { DocumentUploadCard } from "@/components/document-upload-card";
import {
  cancelDocumentAnalysis,
  recoverInterruptedAnalysisJobs,
} from "@/lib/jobs/durable-analysis-runner";
import type {
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import { deriveDocumentCardStatus } from "@/lib/ui/processing-presentation";

describe("UI Consistency, Persistent Document List & Durable Pause/Resume", () => {
  it("keeps uploaded documents visible during background refresh and refresh errors", () => {
    const docs = [
      {
        id: "doc-a",
        fileName: "Judgment_A.pdf",
        byteSize: 102400,
        pageCount: 50,
        createdAt: "2026-12-30T00:00:00Z",
        processingStatus: "PAUSED",
        filacStatus: "PROVISIONAL",
        qaStatus: "PENDING",
        segmentSummary: { totalSegments: 10, completedSegments: 6, failedSegments: 0 },
      },
      {
        id: "doc-b",
        fileName: "Judgment_B.pdf",
        byteSize: 51200,
        pageCount: 20,
        createdAt: "2026-12-30T00:01:00Z",
        processingStatus: "PROCESSING",
        filacStatus: "PROCESSING",
        qaStatus: "PENDING",
        segmentSummary: { totalSegments: 4, completedSegments: 1, failedSegments: 0 },
      },
    ];

    const refreshingHtml = renderToStaticMarkup(
      React.createElement(DocumentList, {
        documents: docs,
        isLoading: false,
        isRefreshing: true,
        error: null,
        onSelectDocument: vi.fn(),
        onStopDocument: vi.fn(),
        onResumeDocument: vi.fn(),
      })
    );
    expect(refreshingHtml).toContain("Judgment_A.pdf");
    expect(refreshingHtml).toContain("Judgment_B.pdf");
    expect(refreshingHtml).toContain("Refreshing...");
    expect(refreshingHtml).toContain("Paused");
    expect(refreshingHtml).toContain("Resume");
    expect(refreshingHtml).toContain("Pause");
    expect(refreshingHtml).not.toContain(">Failed<");

    const errorWithExistingHtml = renderToStaticMarkup(
      React.createElement(DocumentList, {
        documents: docs,
        isLoading: false,
        error: "Temporary network error",
        onSelectDocument: vi.fn(),
      })
    );
    expect(errorWithExistingHtml).toContain("Judgment_A.pdf");
    expect(errorWithExistingHtml).toContain("Judgment_B.pdf");
    expect(errorWithExistingHtml).toContain("Temporary network error");
  });

  it("keeps upload area enabled for new PDFs while another document is processing or paused", () => {
    const htmlWhileProcessing = renderToStaticMarkup(
      React.createElement(DocumentUploadCard, {
        isProcessing: true,
        isUploading: false,
        currentStage: "analyzing",
        errorMessage: null,
        duplicateMessage: null,
        wordCount: 500,
        onWordCountChange: vi.fn(),
        onFileSelected: vi.fn(),
      })
    );
    expect(htmlWhileProcessing).toContain('aria-disabled="false"');
    expect(htmlWhileProcessing).toContain("Select Judgment PDF");

    const htmlWhileUploading = renderToStaticMarkup(
      React.createElement(DocumentUploadCard, {
        isProcessing: true,
        isUploading: true,
        currentStage: "uploading",
        errorMessage: null,
        duplicateMessage: null,
        wordCount: 500,
        onWordCountChange: vi.fn(),
        onFileSelected: vi.fn(),
      })
    );
    expect(htmlWhileUploading).toContain('aria-disabled="true"');
    expect(htmlWhileUploading).toContain("Uploading...");
  });

  it("renders View Summary without Resume for COMPLETED documents", () => {
    const html = renderToStaticMarkup(
      React.createElement(DocumentList, {
        documents: [
          {
            id: "doc-done",
            fileName: "Completed_Case.pdf",
            byteSize: 20480,
            pageCount: 10,
            createdAt: "2026-12-30T00:00:00Z",
            processingStatus: "COMPLETED",
            filacStatus: "COMPLETED",
            qaStatus: "PENDING",
            hasSummary: true,
          },
        ],
        isLoading: false,
        error: null,
        onSelectDocument: vi.fn(),
        onResumeDocument: vi.fn(),
      })
    );
    expect(html).toContain("Completed");
    expect(html).toContain("View Summary");
    expect(html).not.toContain(">Resume<");
  });

  it("maps PAUSED and PAUSING states cleanly without marking them FAILED", () => {
    const paused = deriveDocumentCardStatus({
      processingStatus: "PAUSED",
      filacStatus: "PROVISIONAL",
      qaStatus: "PENDING",
    });
    expect(paused.documentLabel).toBe("Paused");
    expect(paused.documentTone).toBe("neutral");
    expect(paused.filacLabel).toBe("Summary available");

    const pausing = deriveDocumentCardStatus({
      processingStatus: "PAUSING",
      filacStatus: "PROCESSING",
      qaStatus: "PENDING",
    });
    expect(pausing.documentLabel).toBe("Pausing...");
    expect(pausing.documentTone).toBe("info");
  });

  it("persists PAUSED state without marking job FAILED and excludes paused jobs from startup recovery", async () => {
    const mergeMock = vi.fn(async () => {});
    const updateStatusMock = vi.fn(async () => null);

    const docRepo: DocumentRepository = {
      create: vi.fn(),
      findByIdForUser: vi.fn(async () => ({
        id: "doc-1",
        userId: "user-1",
        fileName: "Judgment.pdf",
        mimeType: "application/pdf",
        byteSize: 1000,
        sha256Hash: "h1",
        storagePath: "user-1/doc-1.pdf",
        pageCount: 20,
        extractedText: "Text",
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
      findByHashForUser: vi.fn(),
      listByUser: vi.fn(),
      updateExtractionForUser: vi.fn(),
      deleteForUser: vi.fn(),
    };

    const jobRepo: SummarizationJobRepository = {
      create: vi.fn(),
      findByIdForUser: vi.fn(),
      findLatestByDocumentForUser: vi.fn(async () => ({
        id: "job-1",
        userId: "user-1",
        documentId: "doc-1",
        status: "PROCESSING" as const,
        aiProvider: "groq",
        modelName: "openai/gpt-oss-120b",
        targetWordCount: 500,
        errorMessage: null,
        startedAt: new Date(),
        completedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      })),
      updateStatusForUser: updateStatusMock,
      listByUser: vi.fn(),
    };

    const chunkRepo: DocumentChunkRepository = {
      createMany: vi.fn(),
      updateChunkEmbedding: vi.fn(),
      markChunkEmbeddingFailed: vi.fn(),
      deleteByDocumentForUser: vi.fn(),
      listByDocumentForUser: vi.fn(async () => [
        {
          id: "chunk-0",
          documentId: "doc-1",
          userId: "user-1",
          chunkIndex: 0,
          pageNumber: 1,
          content: "Segment 0",
          tokenCount: 100,
          embeddingStatus: "READY" as const,
          embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
          embeddingDimensions: 768,
          metadata: {
            phase33JobState: {
              status: "PROCESSING" as const,
              totalSegments: 10,
              completedSegments: 4,
              failedSegments: 0,
            },
          },
          createdAt: new Date(),
        },
      ]),
      mergeChunkMetadataKeyForUser: mergeMock,
      similaritySearch: vi.fn(),
    };

    const pauseRes = await cancelDocumentAnalysis({
      documentId: "doc-1",
      userId: "user-1",
      deps: {
        documentRepository: docRepo,
        jobRepository: jobRepo,
        chunkRepository: chunkRepo,
      },
    });

    expect(pauseRes.stopped).toBe(true);
    expect(pauseRes.status).toBe("PAUSED");
    expect(updateStatusMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "QUEUED",
        errorMessage: "PAUSED_BY_USER",
      })
    );
    expect(mergeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "phase33JobState",
        value: expect.objectContaining({
          status: "PAUSED",
          pauseRequested: true,
        }),
      })
    );

    // Verify startup recovery excludes paused jobs
    chunkRepo.listByDocumentForUser = vi.fn(async () => [
      {
        id: "chunk-0",
        documentId: "doc-1",
        userId: "user-1",
        chunkIndex: 0,
        pageNumber: 1,
        content: "Segment 0",
        tokenCount: 100,
        embeddingStatus: "READY" as const,
        embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
        embeddingDimensions: 768,
        metadata: {
          phase33JobState: {
            status: "PAUSED",
            pauseRequested: true,
          },
        },
        createdAt: new Date(),
      },
    ]);

    const recovery = await recoverInterruptedAnalysisJobs({
      findInterruptedJobs: async () => [
        {
          id: "job-1",
          userId: "user-1",
          documentId: "doc-1",
          status: "QUEUED",
          aiProvider: "groq",
          modelName: "openai/gpt-oss-120b",
          targetWordCount: 500,
          errorMessage: "PAUSED_BY_USER",
          startedAt: new Date(),
          completedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
      deps: {
        documentRepository: docRepo,
        jobRepository: jobRepo,
        chunkRepository: chunkRepo,
      },
    });

    expect(recovery.recoveredJobIds).toEqual([]);
    expect(recovery.deferredQuotaJobIds).toEqual([]);
  });
});
