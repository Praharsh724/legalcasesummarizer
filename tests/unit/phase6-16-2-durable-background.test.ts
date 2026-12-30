import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentUploadCard } from "@/components/document-upload-card";
import {
  handleAnalyzeDocumentById,
  handleGetDocumentAnalysisById,
  type DocumentsRouteDeps,
} from "@/lib/api/documents-handler";
import { getGroqRateLimitController } from "@/lib/ai/providers/groq-rate-limiter";
import {
  recoverInterruptedAnalysisJobs,
} from "@/lib/jobs/durable-analysis-runner";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import type {
  DocumentChunkRecord,
  DocumentRecord,
  SummarizationJobRecord,
} from "@/lib/repositories/types";

function makeMockPrismaForChunks(totalCount: number, ownerUserId: string) {
  const allRows: DocumentChunkRecord[] = Array.from(
    { length: totalCount },
    (_, idx) => ({
      id: `chunk-${idx}`,
      userId: ownerUserId,
      documentId: "doc-big",
      chunkIndex: idx,
      pageNumber: Math.floor(idx / 5) + 1,
      content: `Paragraph ${idx}`,
      tokenCount: 10,
      embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      embeddingDimensions: 768,
      embeddingStatus: "READY",
      metadata: { pageNumber: Math.floor(idx / 5) + 1 },
      createdAt: new Date(),
    })
  );

  const findMany = vi.fn().mockImplementation(async (args: {
    where: { documentId: string; userId: string; chunkIndex?: { gt?: number } };
    take: number;
  }) => {
    const gt = args.where.chunkIndex?.gt ?? -1;
    return allRows
      .filter(
        (r) =>
          r.documentId === args.where.documentId &&
          r.userId === args.where.userId &&
          r.chunkIndex > gt
      )
      .slice(0, args.take);
  });

  return { prisma: { documentChunk: { findMany } } as never, findMany };
}

describe("Phase 6.16.2 — Chunk Pagination, Durable Jobs, Quota Persistence & Progress UI", () => {
  beforeEach(() => {
    getGroqRateLimitController().reset();
    vi.restoreAllMocks();
  });

  it.each([500, 501, 712, 1500])(
    "retrieves all %i chunks deterministically with user ownership on every cursor page",
    async (count) => {
      const { prisma, findMany } = makeMockPrismaForChunks(count, "user-1");
      const repo = new PrismaDocumentChunkRepository(prisma);

      const loaded = await repo.listAllByDocumentForUser("doc-big", "user-1", 500);
      expect(loaded).toHaveLength(count);
      expect(loaded[0].chunkIndex).toBe(0);
      expect(loaded[count - 1].chunkIndex).toBe(count - 1);
      const expectedCalls = count % 500 === 0 ? count / 500 + 1 : Math.ceil(count / 500);
      expect(findMany).toHaveBeenCalledTimes(expectedCalls);

      // Cross-user isolation returns 0 chunks
      const other = await repo.listAllByDocumentForUser("doc-big", "user-2", 500);
      expect(other).toHaveLength(0);
    }
  );

  it("enqueues async analysis (202), rejects duplicate (409), returns progress on GET, and enforces ownership (404)", async () => {
    const doc: DocumentRecord = {
      id: "doc-async-1",
      userId: "user-1",
      fileName: "big.pdf",
      mimeType: "application/pdf",
      byteSize: 2048,
      sha256Hash: "h1",
      storagePath: "user-1/documents/doc-async-1/big.pdf",
      pageCount: 150,
      extractedText: "Extracted judgment text.",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const chunk0: DocumentChunkRecord = {
      id: "c-0",
      userId: "user-1",
      documentId: "doc-async-1",
      chunkIndex: 0,
      pageNumber: 1,
      content: "Extracted judgment text.",
      tokenCount: 6,
      embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      embeddingDimensions: 768,
      embeddingStatus: "READY",
      metadata: {
        pageNumber: 1,
        normalizedText: "Extracted judgment text.",
        phase33JobState: {
          jobId: "job-1",
          status: "PROCESSING",
          totalSegments: 20,
          completedSegments: 9,
          failedSegments: 0,
          quotaWaitUntil: null,
          quotaWaitReason: null,
          lastProviderStatus: 200,
          updatedAt: new Date().toISOString(),
        },
      },
      createdAt: new Date(),
    };
    let latestJob: SummarizationJobRecord = {
      id: "job-1",
      userId: "user-1",
      documentId: "doc-async-1",
      status: "FAILED",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: null,
      errorMessage: null,
      startedAt: new Date(),
      completedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const deps: DocumentsRouteDeps = {
      userRepository: {
        findById: vi.fn(),
        findBySupabaseAuthId: vi.fn(async (sbId: string) => ({
          id: sbId === "sb-2" ? "user-2" : "user-1",
          supabaseAuthId: sbId,
          firebaseUid: null,
          email: "u@example.com",
          displayName: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        upsertBySupabaseAuthId: vi.fn(async (input: { supabaseAuthId: string }) => ({
          id: input.supabaseAuthId === "sb-2" ? "user-2" : "user-1",
          supabaseAuthId: input.supabaseAuthId,
          firebaseUid: null,
          email: "u@example.com",
          displayName: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
      documentRepository: {
        findByIdForUser: vi.fn(async (id, uid) =>
          id === "doc-async-1" && uid === "user-1" ? doc : null
        ),
      } as never,
      jobRepository: {
        findLatestByDocumentForUser: vi.fn(async (_id, uid) =>
          uid === "user-1" ? latestJob : null
        ),
        create: vi.fn(async () => latestJob),
        updateStatusForUser: vi.fn(async (p) => {
          latestJob = { ...latestJob, status: p.status };
          return latestJob;
        }),
        claimProcessingLockForUser: vi.fn(async () => {
          latestJob = { ...latestJob, status: "PROCESSING", updatedAt: new Date() };
          return latestJob;
        }),
      } as never,
      chunkRepository: {
        listByDocumentForUser: vi.fn(async (_id, uid) =>
          uid === "user-1" ? [chunk0] : []
        ),
        listAllByDocumentForUser: vi.fn(async (_id, uid) =>
          uid === "user-1" ? [chunk0] : []
        ),
        updateChunkMetadataForUser: vi.fn(async () => undefined),
      } as never,
      storage: {} as never,
      verifySession: async (token) => ({
        id: token === "u2" ? "sb-2" : "sb-1",
        email: token === "u2" ? "u2@example.com" : "u1@example.com",
      }),
    };

    const postReq = new NextRequest("http://localhost/api/documents/doc-async-1/analyze", {
      method: "POST",
      headers: { authorization: "Bearer u1", "Content-Type": "application/json" },
      body: JSON.stringify({ async: true }),
    });
    const postRes = await handleAnalyzeDocumentById(postReq, "doc-async-1", deps);
    expect(postRes.status).toBe(202);
    const postJson = (await postRes.json()) as { accepted: boolean; jobId: string };
    expect(postJson.accepted).toBe(true);
    expect(postJson.jobId).toBe("job-1");

    // Duplicate submission returns 409
    const dupReq = new NextRequest("http://localhost/api/documents/doc-async-1/analyze", {
      method: "POST",
      headers: { authorization: "Bearer u1", "Content-Type": "application/json" },
      body: JSON.stringify({ async: true }),
    });
    const dupRes = await handleAnalyzeDocumentById(dupReq, "doc-async-1", deps);
    expect(dupRes.status).toBe(409);

    // GET returns progress
    const getReq = new NextRequest("http://localhost/api/documents/doc-async-1/analyze", {
      method: "GET",
      headers: { authorization: "Bearer u1" },
    });
    const getRes = await handleGetDocumentAnalysisById(getReq, "doc-async-1", deps);
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { progress: { completedSegments: number; totalSegments: number } };
    expect(getJson.progress.completedSegments).toBe(9);
    expect(getJson.progress.totalSegments).toBe(20);

    // Cross-user GET returns 404
    const crossReq = new NextRequest("http://localhost/api/documents/doc-async-1/analyze", {
      method: "GET",
      headers: { authorization: "Bearer u2" },
    });
    const crossRes = await handleGetDocumentAnalysisById(crossReq, "doc-async-1", deps);
    expect(crossRes.status).toBe(404);
  });

  it("defers interrupted jobs with active quotaWaitUntil and restores rate-limiter cooldown on restart", async () => {
    const futureIso = new Date(Date.now() + 30_000).toISOString();
    const interruptedJob: SummarizationJobRecord = {
      id: "job-quota-1",
      userId: "user-1",
      documentId: "doc-q",
      status: "PROCESSING",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: null,
      errorMessage: null,
      startedAt: new Date(Date.now() - 200_000),
      completedAt: null,
      createdAt: new Date(Date.now() - 200_000),
      updatedAt: new Date(Date.now() - 120_000),
    };

    const result = await recoverInterruptedAnalysisJobs({
      findInterruptedJobs: async () => [interruptedJob],
      deps: {
        documentRepository: { findByIdForUser: vi.fn() } as never,
        jobRepository: { findLatestByDocumentForUser: vi.fn() } as never,
        chunkRepository: {
          listByDocumentForUser: vi.fn().mockResolvedValue([
            {
              id: "c0",
              metadata: {
                phase33JobState: {
                  jobId: "job-quota-1",
                  status: "QUOTA_WAITING",
                  totalSegments: 20,
                  completedSegments: 9,
                  failedSegments: 0,
                  quotaWaitUntil: futureIso,
                  quotaWaitReason: "TPM reset",
                  lastProviderStatus: 429,
                  updatedAt: new Date().toISOString(),
                },
              },
            },
          ]),
        } as never,
      },
    });

    expect(result.deferredQuotaJobIds).toEqual(["job-quota-1"]);
    expect(result.recoveredJobIds).toEqual([]);
    expect(getGroqRateLimitController().getSnapshot().cooldownRemainingMs).toBeGreaterThan(20_000);
  });

  it("renders completed/total segments and QUOTA_WAITING indicator in DocumentUploadCard", () => {
    const html = renderToStaticMarkup(
      React.createElement(DocumentUploadCard, {
        isProcessing: true,
        currentStage: "analyzing",
        analysisProgress: {
          status: "QUOTA_WAITING",
          totalSegments: 20,
          completedSegments: 9,
          failedSegments: 0,
          quotaWaitUntil: new Date(Date.now() + 60_000).toISOString(),
          quotaWaitReason: "Rate limit",
        },
        errorMessage: null,
        duplicateMessage: null,
        onWordCountChange: vi.fn(),
        onFileSelected: vi.fn(),
      })
    );

    expect(html).toContain("9 of 20 sections");
    expect(html).toContain("Estimating completion time");
  });
});
