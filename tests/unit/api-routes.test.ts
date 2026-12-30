import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { handleGetSummaries, handlePostSummary } from "@/lib/api/summaries-handler";
import { handleRagQuery } from "@/lib/api/rag-handler";
import { extractDocumentText } from "@/lib/documents/extractor";
import type {
  DocumentChunkRepository,
  SummaryRepository,
  UsageEventRepository,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";

function makeMockDeps() {
  const user: UserRecord = {
    id: "pg-user-1",
    supabaseAuthId: "pg-user-1",
    firebaseUid: null,
    email: "user@example.com",
    displayName: "Counsel",
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const userRepository: UserRepository = {
    findById: vi.fn().mockResolvedValue(user),
    findBySupabaseAuthId: vi.fn().mockResolvedValue(user),
    upsertBySupabaseAuthId: vi.fn().mockResolvedValue(user),
  };

  const summaryRepository: SummaryRepository = {
    findByIdForUser: vi.fn(),
    listByUserId: vi.fn().mockResolvedValue([]),
    listByUser: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    create: vi.fn(),
    upsertMigratedSummary: vi.fn(),
    deleteForUser: vi.fn(),
  };

  const usageEventRepository: UsageEventRepository = {
    create: vi.fn(),
    listByUser: vi.fn(),
    getTotalsForUserSince: vi.fn().mockResolvedValue({
      totalRequests: 0,
      totalTokensIn: 0,
      totalTokensOut: 0,
      cacheHits: 0,
    }),
  };

  const chunkRepository: DocumentChunkRepository = {
    createMany: vi.fn(),
    updateChunkEmbedding: vi.fn(),
    markChunkEmbeddingFailed: vi.fn(),
    listByDocumentForUser: vi.fn(),
    deleteByDocumentForUser: vi.fn(),
    similaritySearch: vi.fn().mockResolvedValue([]),
  };

  const verifySession = vi.fn().mockResolvedValue({
    id: "pg-user-1",
    email: "user@example.com",
    displayName: "Counsel",
  });

  return {
    user,
    userRepository,
    summaryRepository,
    usageEventRepository,
    chunkRepository,
    verifySession,
  };
}

describe("Phase 2 API Routes: Auth, Validation & Quota", () => {
  it("rejects unauthenticated GET /api/summaries with 401", async () => {
    const deps = makeMockDeps();
    const req = new NextRequest("http://localhost/api/summaries", {
      headers: { Authorization: "Basic bad" },
    });
    const res = await handleGetSummaries(req, deps);
    expect(res.status).toBe(401);
  });

  it("returns user-scoped summaries on authenticated GET /api/summaries", async () => {
    const deps = makeMockDeps();
    const req = new NextRequest("http://localhost/api/summaries?limit=10&search=contract", {
      headers: { Authorization: "Bearer valid-token" },
    });
    const res = await handleGetSummaries(req, deps);
    expect(res.status).toBe(200);
    expect(deps.summaryRepository.listByUser).toHaveBeenCalledWith({
      userId: "pg-user-1",
      limit: 10,
      cursor: undefined,
      search: "contract",
    });
  });

  it("rejects oversized/quota-exceeded POST /api/summaries with 429", async () => {
    const deps = makeMockDeps();
    (deps.usageEventRepository.getTotalsForUserSince as ReturnType<typeof vi.fn>).mockResolvedValue({
      totalRequests: 50,
      totalTokensIn: 0,
      totalTokensOut: 0,
      cacheHits: 0,
    });
    const req = new NextRequest("http://localhost/api/summaries", {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ documentDataUri: "data:application/pdf;base64,JVBERi0=" }),
    });
    const res = await handlePostSummary(req, deps);
    expect(res.status).toBe(429);
  });

  it("rejects unauthenticated and invalid POST /api/rag/query requests", async () => {
    const deps = makeMockDeps();
    const unauthReq = new NextRequest("http://localhost/api/rag/query", {
      method: "POST",
      headers: { Authorization: "Basic bad" },
      body: JSON.stringify({ question: "What is the holding?" }),
    });
    expect((await handleRagQuery(unauthReq, deps)).status).toBe(401);

    const badReq = new NextRequest("http://localhost/api/rag/query", {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ question: "hi" }),
    });
    expect((await handleRagQuery(badReq, deps)).status).toBe(400);
  });

  it("explicitly rejects legacy binary .doc extraction", async () => {
    await expect(
      extractDocumentText({
        buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0]),
        detectedType: "doc",
      })
    ).rejects.toThrow(/Legacy binary \.doc/);
  });
});
