import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  DEFAULT_MAX_SEGMENT_TOKENS,
  segmentProvenanceUnits,
} from "@/lib/ai/analysis/legal-segmenter";
import {
  buildSectionAnalysisUserPrompt,
  estimateSectionAnalysisTokenBudget,
  SECTION_ANALYSIS_MAX_OUTPUT_TOKENS,
} from "@/lib/ai/analysis/section-analyzer";
import {
  extractGroqRateLimitHeaders,
  getGroqRateLimitController,
  GroqRateLimitController,
  parseRateLimitDurationMs,
} from "@/lib/ai/providers/groq-rate-limiter";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import {
  clearAIUsageAttempts,
  getRecentAIUsageAttempts,
} from "@/lib/ai/telemetry/groq-usage-tracker";
import { normalizeAIProviderError } from "@/lib/ai/utils/provider-error";
import { countLegalTokens } from "@/lib/ai/analysis/tokenizer";
import {
  HierarchicalAnalysisError,
  HierarchicalAnalysisService,
  STALE_ANALYSIS_JOB_MS,
} from "@/lib/services/hierarchical-analysis.service";
import type {
  DocumentChunkRecord,
  DocumentRecord,
  SummarizationJobRecord,
} from "@/lib/repositories/types";

describe("Phase 6.14 — Groq 413/429 Remediation, Token Budget & Job Lock", () => {
  beforeEach(() => {
    delete process.env.DATABASE_URL;
    process.env.GROQ_API_KEY = "test-groq-key";
    clearAIUsageAttempts();
    getGroqRateLimitController().reset();
    vi.restoreAllMocks();
  });

  it("classifies HTTP 413 with billing URL as AI_CONTEXT_LENGTH_EXCEEDED, never AI_BILLING_REQUIRED", () => {
    const err = normalizeAIProviderError(
      new Error(
        "HTTP 413: Request too large for model `openai/gpt-oss-120b` in organization `org_123` on tokens per minute (TPM): Limit 8000, Requested 8900. Need more tokens? Upgrade at https://console.groq.com/settings/billing"
      ),
      "groq"
    );
    expect(err.statusCode).toBe(413);
    expect(err.code).toBe("AI_CONTEXT_LENGTH_EXCEEDED");
    expect(err.retryable).toBe(false);
  });

  it("distinguishes HTTP 413 payload-size vs context-length, and normalizes 429, 5xx, network, timeout", () => {
    const payloadErr = normalizeAIProviderError(
      new Error("HTTP 413: Request entity too large"),
      "groq"
    );
    expect(payloadErr.statusCode).toBe(413);
    expect(payloadErr.code).toBe("AI_PAYLOAD_TOO_LARGE");
    expect(payloadErr.retryable).toBe(false);

    const rateErr = normalizeAIProviderError(new Error("HTTP 429: Rate limit"), "groq");
    expect(rateErr.code).toBe("AI_RATE_LIMITED");
    expect(rateErr.retryable).toBe(true);

    const serverErr = normalizeAIProviderError(new Error("HTTP 503: Unavailable"), "groq");
    expect(serverErr.code).toBe("AI_PROVIDER_ERROR");
    expect(serverErr.statusCode).toBe(503);
    expect(serverErr.retryable).toBe(true);

    const netErr = normalizeAIProviderError(new Error("fetch failed: ECONNRESET"), "groq");
    expect(netErr.code).toBe("AI_PROVIDER_ERROR");
    expect(netErr.statusCode).toBe(503);
    expect(netErr.retryable).toBe(true);

    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    const timeoutErr = normalizeAIProviderError(abortErr, "groq");
    expect(timeoutErr.code).toBe("AI_TIMEOUT");
    expect(timeoutErr.statusCode).toBe(504);
    expect(timeoutErr.retryable).toBe(true);
  });

  it("does not retry HTTP 413 in OpenAICompatibleProvider and records exact telemetry", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            message:
              "Request too large for model on TPM: Limit 8000, Requested 8500. https://console.groq.com/settings/billing",
          },
        }),
        { status: 413, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider("groq");
    await expect(
      provider.generateStructured({
        systemPrompt: "Sys",
        userPrompt: "User",
        schema: z.object({ ok: z.boolean() }),
        options: { maxRetries: 2 },
      })
    ).rejects.toMatchObject({
      statusCode: 413,
      code: "AI_CONTEXT_LENGTH_EXCEEDED",
      retryable: false,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const attempts = getRecentAIUsageAttempts(5);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].httpStatus).toBe(413);
    expect(attempts[0].errorCategory).toBe("AI_CONTEXT_LENGTH_EXCEEDED");
    expect(attempts[0].success).toBe(false);
  });

  it("parses Groq rate-limit durations and enforces bounded concurrency + cooldown", async () => {
    expect(parseRateLimitDurationMs("1m2.5s")).toBe(62500);
    expect(parseRateLimitDurationMs("500ms")).toBe(500);
    expect(parseRateLimitDurationMs("4")).toBe(4000);

    const headers = new Headers({
      "x-ratelimit-limit-requests": "30",
      "x-ratelimit-remaining-requests": "0",
      "x-ratelimit-reset-requests": "2s",
      "x-ratelimit-limit-tokens": "8000",
      "x-ratelimit-remaining-tokens": "100",
      "x-ratelimit-reset-tokens": "1.5s",
      "retry-after": "1",
    });
    const parsed = extractGroqRateLimitHeaders(headers);
    expect(parsed.limitTokens).toBe(8000);
    expect(parsed.remainingTokens).toBe(100);
    expect(parsed.resetTokensMs).toBe(1500);
    expect(parsed.retryAfterMs).toBe(1000);

    const controller = new GroqRateLimitController(1);
    const release1 = await controller.acquire();
    expect(controller.getSnapshot().activeCount).toBe(1);

    let secondAcquired = false;
    const p2 = controller.acquire().then((rel) => {
      secondAcquired = true;
      return rel;
    });
    await Promise.resolve();
    expect(secondAcquired).toBe(false);
    release1();
    const release2 = await p2;
    expect(secondAcquired).toBe(true);
    release2();
  });

  it("splits oversized unpunctuated legal paragraphs and keeps segment request budget under 8k TPM", () => {
    expect(DEFAULT_MAX_SEGMENT_TOKENS).toBeLessThanOrEqual(3500);
    const hugeWords = Array.from({ length: 4500 }, (_, i) => `clause${i}`).join(" ");
    const segments = segmentProvenanceUnits({
      documentId: "doc-1",
      units: [
        {
          chunkIndex: 0,
          pageNumber: 1,
          paragraphNumber: 1,
          sectionHeading: "Facts",
          normalizedText: hugeWords,
        },
      ],
    });
    expect(segments.length).toBeGreaterThan(1);
    for (const seg of segments) {
      expect(countLegalTokens(seg.content)).toBeLessThanOrEqual(DEFAULT_MAX_SEGMENT_TOKENS + 300);
      const userPrompt = buildSectionAnalysisUserPrompt(seg);
      const budget = estimateSectionAnalysisTokenBudget({ userPrompt });
      expect(budget.estimatedInputTokens).toBeLessThan(4800);
      expect(budget.estimatedTotalTokens).toBeLessThan(
        4800 + SECTION_ANALYSIS_MAX_OUTPUT_TOKENS
      );
    }
  });

  it("respects job.updatedAt heartbeat (not just startedAt) and atomic lock claim for 409", async () => {
    const now = Date.now();
    const doc: DocumentRecord = {
      id: "doc-hb",
      userId: "user-1",
      fileName: "154p.pdf",
      mimeType: "application/pdf",
      byteSize: 1000,
      sha256Hash: "abc",
      storagePath: "user-1/documents/doc-hb/154p.pdf",
      pageCount: 1,
      extractedText: "Court judgment text.",
      createdAt: new Date(now - 600_000),
      updatedAt: new Date(now - 600_000),
    };
    const chunk: DocumentChunkRecord = {
      id: "c-0",
      userId: "user-1",
      documentId: "doc-hb",
      chunkIndex: 0,
      pageNumber: 1,
      content: "Court judgment text.",
      tokenCount: 5,
      embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      embeddingDimensions: 768,
      embeddingStatus: "READY",
      metadata: { pageNumber: 1, normalizedText: "Court judgment text." },
      createdAt: new Date(),
    };
    const activeJob: SummarizationJobRecord = {
      id: "job-1",
      userId: "user-1",
      documentId: "doc-hb",
      status: "PROCESSING",
      aiProvider: "groq",
      modelName: "openai/gpt-oss-120b",
      targetWordCount: null,
      errorMessage: null,
      startedAt: new Date(now - STALE_ANALYSIS_JOB_MS - 60_000),
      completedAt: null,
      createdAt: new Date(now - STALE_ANALYSIS_JOB_MS - 60_000),
      updatedAt: new Date(now - 5_000), // Recent heartbeat!
    };

    const service = new HierarchicalAnalysisService({
      documentRepository: {
        findByIdForUser: vi.fn().mockResolvedValue(doc),
      } as never,
      chunkRepository: {
        listByDocumentForUser: vi.fn().mockResolvedValue([chunk]),
      } as never,
      jobRepository: {
        findLatestByDocumentForUser: vi.fn().mockResolvedValue(activeJob),
      } as never,
    });

    await expect(
      service.analyzeDocument({ documentId: "doc-hb", userId: "user-1" })
    ).rejects.toThrowError(HierarchicalAnalysisError);

    // Also verify atomic claim returning null triggers 409
    const staleJob: SummarizationJobRecord = {
      ...activeJob,
      updatedAt: new Date(now - STALE_ANALYSIS_JOB_MS - 5_000),
    };
    const atomicService = new HierarchicalAnalysisService({
      documentRepository: {
        findByIdForUser: vi.fn().mockResolvedValue(doc),
      } as never,
      chunkRepository: {
        listByDocumentForUser: vi.fn().mockResolvedValue([chunk]),
      } as never,
      jobRepository: {
        findLatestByDocumentForUser: vi.fn().mockResolvedValue(staleJob),
        claimProcessingLockForUser: vi.fn().mockResolvedValue(null),
      } as never,
    });

    await expect(
      atomicService.analyzeDocument({ documentId: "doc-hb", userId: "user-1" })
    ).rejects.toMatchObject({ statusCode: 409, code: "ANALYSIS_IN_PROGRESS" });
  });
});
