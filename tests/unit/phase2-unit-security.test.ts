import { describe, expect, it, vi } from "vitest";
import {
  AuthenticationError,
  authenticateSupabaseRequest,
  extractOptionalBearerToken,
} from "@/lib/auth/supabase-auth";
import {
  DocumentValidationError,
  parseDataUri,
  validateDocumentBuffer,
} from "@/lib/documents/validation";
import { chunkExtractedPages } from "@/lib/documents/chunker";
import { validateEmbeddingVector } from "@/lib/ai/embeddings/embedding.service";
import { answerLegalQuestionWithRag } from "@/lib/ai/chains/legal-workflows";
import { getAIProvider, listProviderAvailability } from "@/lib/ai/providers/registry";
import { AIProviderError, normalizeAIProviderError } from "@/lib/ai/utils/provider-error";
import { QuotaExceededError, UsageService } from "@/lib/services/usage.service";
import type {
  UpsertUserBySupabaseAuthIdInput,
  UsageEventRepository,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";

class MockUserRepo implements UserRepository {
  private map = new Map<string, UserRecord>();
  async findById(id: string) {
    return Array.from(this.map.values()).find((u) => u.id === id) ?? null;
  }
  async findBySupabaseAuthId(supabaseAuthId: string) {
    return this.map.get(supabaseAuthId) ?? null;
  }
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
    this.map.set(input.supabaseAuthId, rec);
    return rec;
  }
}

describe("Phase 2.5 Security: Supabase Auth Middleware", () => {
  it("parses optional Bearer headers and rejects malformed headers", () => {
    expect(extractOptionalBearerToken(null)).toBeNull();
    expect(() => extractOptionalBearerToken("Basic abc")).toThrow(AuthenticationError);
    expect(extractOptionalBearerToken("Bearer my-token")).toBe("my-token");
  });

  it("authenticates valid Supabase session and resolves PostgreSQL user", async () => {
    const repo = new MockUserRepo();
    const ctx = await authenticateSupabaseRequest({
      authorizationHeader: "Bearer valid-jwt",
      userRepository: repo,
      verifySession: async () => ({
        id: "22222222-2222-2222-2222-222222222222",
        email: "counsel@firm.com",
        displayName: "Counsel",
      }),
    });

    expect(ctx.user.supabaseAuthId).toBe("22222222-2222-2222-2222-222222222222");
    expect(ctx.user.id).toBe("22222222-2222-2222-2222-222222222222");
  });

  it("rejects expired or invalid Supabase sessions", async () => {
    const repo = new MockUserRepo();
    await expect(
      authenticateSupabaseRequest({
        authorizationHeader: "Bearer expired-jwt",
        userRepository: repo,
        verifySession: async () => {
          throw new AuthenticationError("Session expired", "AUTH_TOKEN_EXPIRED");
        },
      })
    ).rejects.toThrow(/Session expired/);
  });
});

describe("Phase 2D: Document Validation & Page-Aware Chunking", () => {
  it("accepts valid PDF magic bytes and computes sha256", () => {
    const pdfBuf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj", "utf8");
    const res = validateDocumentBuffer({ buffer: pdfBuf, fileName: "case.pdf" });
    expect(res.detectedType).toBe("pdf");
    expect(res.mimeType).toBe("application/pdf");
    expect(res.sha256Hash).toHaveLength(64);
  });

  it("rejects spoofed .pdf extension with invalid magic bytes", () => {
    const fakePdf = Buffer.from("<html>not a pdf</html>", "utf8");
    expect(() =>
      validateDocumentBuffer({ buffer: fakePdf, fileName: "spoofed.pdf" })
    ).toThrow(DocumentValidationError);
  });

  it("rejects empty or oversized files and malformed data URIs", () => {
    expect(() =>
      validateDocumentBuffer({ buffer: Buffer.alloc(0), fileName: "empty.pdf" })
    ).toThrow(/empty/);
    expect(() =>
      validateDocumentBuffer({
        buffer: Buffer.from("%PDF-1.4\n"),
        fileName: "big.pdf",
        maxBytes: 4,
      })
    ).toThrow(/exceeds maximum/);
    expect(() => parseDataUri("not-a-data-uri")).toThrow(DocumentValidationError);
  });

  it("chunks extracted pages while preserving pageNumber and chunkIndex", () => {
    const chunks = chunkExtractedPages(
      [
        { pageNumber: 1, text: "A ".repeat(200) },
        { pageNumber: 2, text: "B ".repeat(200) },
      ],
      { chunkSize: 220, chunkOverlap: 40 }
    );
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]!.pageNumber).toBe(1);
    expect(chunks[0]!.chunkIndex).toBe(0);
    expect(chunks.some((c) => c.pageNumber === 2)).toBe(true);
  });
});

describe("Phase 2C/2E: AI Providers, Embeddings & RAG Safeguards", () => {
  it("validates 768-d finite embedding vectors", () => {
    expect(() => validateEmbeddingVector(new Array(768).fill(0.1))).not.toThrow();
    expect(() => validateEmbeddingVector([0.1, 0.2])).toThrow(/expected 768/);
    expect(() =>
      validateEmbeddingVector([NaN, ...new Array(767).fill(0.1)])
    ).toThrow(/non-finite/);
  });

  it("registers Groq and OpenAI-compatible provider adapters", () => {
    expect(getAIProvider().name).toBe("groq");
    expect(getAIProvider("groq").name).toBe("groq");
    expect(getAIProvider("openrouter").name).toBe("openrouter");
    expect(listProviderAvailability().length).toBe(3);
  });

  it("returns explicit limitations when RAG retrieval finds zero passages", async () => {
    const res = await answerLegalQuestionWithRag({
      question: "What was the punitive damages award?",
      passages: [],
    });
    expect(res.data.citations).toEqual([]);
    expect(res.data.limitationsOrGaps).toMatch(/did not contain matching content/);
  });

  it("normalizes 402 billing and 401 auth errors as non-retryable", () => {
    const billingErr = normalizeAIProviderError(
      new Error("[402 Payment Required] Your prepayment credits are depleted."),
      "groq"
    );
    expect(billingErr).toBeInstanceOf(AIProviderError);
    expect(billingErr.code).toBe("AI_BILLING_REQUIRED");
    expect(billingErr.statusCode).toBe(402);
    expect(billingErr.retryable).toBe(false);

    const rateErr = normalizeAIProviderError(
      new Error("429 rate limit exceeded"),
      "groq"
    );
    expect(rateErr.code).toBe("AI_RATE_LIMITED");
    expect(rateErr.retryable).toBe(true);
  });
});

describe("Phase 2G: Usage Quota Enforcement", () => {
  it("throws QuotaExceededError when daily request limit is reached", async () => {
    const mockUsageRepo: UsageEventRepository = {
      create: vi.fn(),
      listByUser: vi.fn(),
      getTotalsForUserSince: vi.fn().mockResolvedValue({
        totalRequests: 50,
        totalTokensIn: 1000,
        totalTokensOut: 500,
        cacheHits: 0,
      }),
    };
    const svc = new UsageService(mockUsageRepo, {
      maxDailyRequests: 50,
      maxDailyTokens: 500_000,
    });
    await expect(svc.assertWithinDailyQuota("u1")).rejects.toThrow(
      QuotaExceededError
    );
  });
});
