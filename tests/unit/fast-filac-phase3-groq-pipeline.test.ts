import { describe, expect, it, vi } from "vitest";
import { AI_CONFIG } from "@/lib/ai/config/ai-config";
import type { AnalysisSegment } from "@/lib/ai/analysis/legal-segmenter";
import type { SegmentAnalysisRecord } from "@/lib/ai/analysis/section-analyzer";
import type { ConsolidatedAnalysisResult } from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type { AIProviderAdapter } from "@/lib/ai/types";
import { normalizeAIProviderError } from "@/lib/ai/utils/provider-error";
import {
  computeFilacInputFingerprint,
  FILAC_SECTION_MAX_OUTPUT_TOKENS,
  FilacGenerationService,
} from "@/lib/services/filac-generation.service";
import { isSegmentCheckpointCompatible } from "@/lib/services/hierarchical-analysis.service";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
  SummaryRepository,
} from "@/lib/repositories/types";

function makeConsolidated(): ConsolidatedAnalysisResult {
  return {
    documentId: "doc-1",
    analysisVersion: "3.3.0",
    consolidatedAt: new Date().toISOString(),
    findings: [
      {
        findingId: "seg-0:f:0",
        category: "FACTS",
        attribution: "PROCEDURAL_RECORD",
        statement: "Appellant filed suit in 2024 regarding breach of contract.",
        sourceLocations: [
          { sourceSegmentId: "seg-0", pageNumber: 1, paragraphNumber: 1, sectionHeading: null, supportingPassage: "suit in 2024" },
        ],
        confidence: "HIGH",
        verificationStatus: "VERIFIED_SOURCE",
        chronologyOrder: 1,
        relatedFindingIds: [],
        mergedFromCount: 1,
      },
      {
        findingId: "seg-0:f:1",
        category: "LEGAL_ISSUES",
        attribution: "COURT_OBSERVATION",
        statement: "Whether the limitation clause bars recovery.",
        sourceLocations: [
          { sourceSegmentId: "seg-0", pageNumber: 1, paragraphNumber: 2, sectionHeading: null, supportingPassage: "limitation clause" },
        ],
        confidence: "HIGH",
        verificationStatus: "VERIFIED_SOURCE",
        chronologyOrder: 2,
        relatedFindingIds: [],
        mergedFromCount: 1,
      },
      {
        findingId: "seg-0:f:2",
        category: "STATUTES_AND_PROVISIONS",
        attribution: "JUDICIAL_FINDING",
        statement: "Section 73 of the Contract Act governs damages.",
        sourceLocations: [
          { sourceSegmentId: "seg-0", pageNumber: 2, paragraphNumber: 3, sectionHeading: null, supportingPassage: "Section 73" },
        ],
        confidence: "HIGH",
        verificationStatus: "VERIFIED_SOURCE",
        chronologyOrder: 3,
        relatedFindingIds: [],
        mergedFromCount: 1,
      },
      {
        findingId: "seg-0:f:3",
        category: "COURT_REASONING",
        attribution: "JUDICIAL_FINDING",
        statement: "The Court held the limitation clause inapplicable to wilful default.",
        sourceLocations: [
          { sourceSegmentId: "seg-0", pageNumber: 2, paragraphNumber: 4, sectionHeading: null, supportingPassage: "wilful default" },
        ],
        confidence: "HIGH",
        verificationStatus: "VERIFIED_SOURCE",
        chronologyOrder: 4,
        relatedFindingIds: [],
        mergedFromCount: 1,
      },
      {
        findingId: "seg-0:f:4",
        category: "INTERIM_OR_FINAL_DECISIONS",
        attribution: "JUDICIAL_FINDING",
        statement: "Appeal allowed with costs.",
        sourceLocations: [
          { sourceSegmentId: "seg-0", pageNumber: 3, paragraphNumber: 5, sectionHeading: null, supportingPassage: "Appeal allowed" },
        ],
        confidence: "HIGH",
        verificationStatus: "VERIFIED_SOURCE",
        chronologyOrder: 5,
        relatedFindingIds: [],
        mergedFromCount: 1,
      },
    ],
    unresolvedQuestions: [],
    conflicts: [],
    missingEvidence: [],
    stats: {
      totalRawFindings: 5,
      consolidatedFindingCount: 5,
      duplicateMergedCount: 0,
      conflictCount: 0,
      missingEvidenceCount: 0,
      provenanceCoverageRatio: 1,
    },
  };
}

function makeSectionLlmOutput(sectionKey: string) {
  const map: Record<string, { findingId: string; category: string; attribution: string }> = {
    FACTS: { findingId: "seg-0:f:0", category: "FACTS", attribution: "PROCEDURAL_RECORD" },
    ISSUES: { findingId: "seg-0:f:1", category: "LEGAL_ISSUES", attribution: "COURT_OBSERVATION" },
    LAW: { findingId: "seg-0:f:2", category: "STATUTES_AND_PROVISIONS", attribution: "JUDICIAL_FINDING" },
    APPLICATION: { findingId: "seg-0:f:3", category: "COURT_REASONING", attribution: "JUDICIAL_FINDING" },
    CONCLUSION: { findingId: "seg-0:f:4", category: "INTERIM_OR_FINAL_DECISIONS", attribution: "JUDICIAL_FINDING" },
  };
  const info = map[sectionKey]!;
  return {
    title: sectionKey.charAt(0) + sectionKey.slice(1).toLowerCase(),
    summaryText: `${sectionKey} grounded summary text.`,
    claims: [
      {
        claimId: `claim-${sectionKey}`,
        statement: `${sectionKey} claim.`,
        category: info.category,
        attribution: info.attribution,
        confidence: "HIGH",
        findingIds: [info.findingId],
      },
    ],
    missingEvidenceNotes: [],
  };
}

function buildFilacHarness(initialMeta: Record<string, unknown>) {
  const anchorChunk: DocumentChunkRecord = {
    id: "chunk-0",
    documentId: "doc-1",
    userId: "user-1",
    chunkIndex: 0,
    pageNumber: 1,
    content: "Judgment text.",
    tokenCount: 10,
    metadata: initialMeta,
    embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
    embeddingDimensions: 768,
    embeddingStatus: "READY",
    createdAt: new Date(),
  };

  const listByDocumentForUser = vi.fn(async () => [anchorChunk]);
  const mergeChunkMetadataKeyForUser = vi.fn(
    async (p: { key: string; value: unknown }) => {
      anchorChunk.metadata = {
        ...(anchorChunk.metadata as Record<string, unknown>),
        [p.key]: p.value,
      };
    }
  );
  const updateChunkMetadataForUser = vi.fn(
    async (p: { metadata: Record<string, unknown> }) => {
      anchorChunk.metadata = p.metadata;
    }
  );

  const docRepo: DocumentRepository = {
    findByIdForUser: vi.fn(async () => ({
      id: "doc-1",
      userId: "user-1",
      fileName: "judgment.pdf",
      mimeType: "application/pdf",
      byteSize: 1000,
      sha256Hash: "hash-1",
      storagePath: "user-1/documents/doc-1/judgment.pdf",
      status: "COMPLETED",
      extractedText: "Judgment text.",
      pageCount: 3,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    findByHashForUser: vi.fn(async () => null),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
    create: vi.fn(),
    updateExtractionForUser: vi.fn(),
    deleteForUser: vi.fn(),
  };

  let jobCounter = 0;
  const jobRepo: SummarizationJobRepository = {
    findByIdForUser: vi.fn(async () => null),
    findLatestByDocumentForUser: vi.fn(async () => null),
    create: vi.fn(async (input) => {
      jobCounter += 1;
      const job: SummarizationJobRecord = {
        id: `job-${jobCounter}`,
        userId: input.userId,
        documentId: input.documentId,
        status: "QUEUED",
        aiProvider: input.aiProvider,
        modelName: input.modelName,
        targetWordCount: null,
        errorMessage: null,
        startedAt: null,
        completedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return job;
    }),
    updateStatusForUser: vi.fn(async () => null),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
  };

  const chunkRepo: DocumentChunkRepository = {
    createMany: vi.fn(async () => 0),
    updateChunkEmbedding: vi.fn(async () => {}),
    markChunkEmbeddingFailed: vi.fn(async () => {}),
    mergeChunkMetadataKeyForUser,
    updateChunkMetadataForUser,
    listByDocumentForUser,
    deleteByDocumentForUser: vi.fn(async () => 0),
    similaritySearch: vi.fn(async () => []),
  };

  const summaryRepo: SummaryRepository = {
    findByIdForUser: vi.fn(async () => null),
    listByUserId: vi.fn(async () => []),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
    create: vi.fn(async (input) => ({
      id: "sum-1",
      userId: input.userId,
      documentId: input.documentId,
      jobId: input.jobId,
      facts: input.facts,
      issues: input.issues,
      law: input.law,
      analysis: input.analysis,
      conclusion: input.conclusion,
      legacyFirestoreId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
    upsertMigratedSummary: vi.fn(),
    deleteForUser: vi.fn(async () => true),
  };

  return {
    anchorChunk,
    listByDocumentForUser,
    mergeChunkMetadataKeyForUser,
    service: new FilacGenerationService({
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
      summaryRepository: summaryRepo,
    }),
  };
}

describe("Phase 3 — Groq LLM Pipeline & FILAC Generation Optimization", () => {
  it("passes bounded maxOutputTokens + low reasoningEffort, fetches only anchor chunk (limit=1), and trims prompt noise", async () => {
    const consolidated = makeConsolidated();
    const harness = buildFilacHarness({ phase33Consolidated: consolidated });

    const capturedCalls: Array<{
      userPrompt: string;
      maxOutputTokens?: number;
      reasoningEffort?: string;
    }> = [];

    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async (p) => {
        const match = /Target FILAC Section: (\w+)/.exec(p.userPrompt);
        const sectionKey = match?.[1] ?? "FACTS";
        capturedCalls.push({
          userPrompt: p.userPrompt,
          maxOutputTokens: p.options?.maxOutputTokens,
          reasoningEffort: p.options?.reasoningEffort,
        });
        return {
          data: makeSectionLlmOutput(sectionKey),
          provider: "groq" as const,
          modelName: AI_CONFIG.groq.defaultModel,
          usage: { tokensIn: 180, tokensOut: 90 },
          durationMs: 10,
        };
      }),
    };

    const res = await harness.service.generateFilacSummary({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: provider,
    });

    expect(res.deduplicated).toBe(false);
    expect(res.payload.status).toBe("COMPLETED");
    expect(harness.listByDocumentForUser).toHaveBeenCalledWith("doc-1", "user-1", 1);
    expect(capturedCalls).toHaveLength(5);
    for (const call of capturedCalls) {
      expect(call.maxOutputTokens).toBe(FILAC_SECTION_MAX_OUTPUT_TOKENS);
      expect(call.reasoningEffort).toBe(AI_CONFIG.groq.sectionAnalysisReasoningEffort);
      expect(call.userPrompt).not.toContain("Document ID:");
      expect(call.userPrompt).not.toContain("Unresolved Questions: []");
    }
  });

  it("validates FILAC checkpoint fingerprint and rejects stale checkpoints on findings/model change", async () => {
    const consolidated = makeConsolidated();
    const staleConsolidated = makeConsolidated();
    staleConsolidated.findings[0]!.statement = "Old modified statement.";

    const staleFingerprint = computeFilacInputFingerprint({
      consolidated: staleConsolidated,
      provider: "groq" as const,
      modelName: AI_CONFIG.groq.defaultModel,
    });

    const harness = buildFilacHarness({
      phase33Consolidated: consolidated,
      phase34Checkpoints: {
        fingerprint: staleFingerprint,
        sections: {
          FACTS: {
            key: "FACTS",
            title: "Facts",
            summaryText: "Stale facts.",
            claims: [],
            validationStatus: "VERIFIED",
            missingEvidenceNotes: [],
          },
        },
      },
    });

    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async (p) => {
        const match = /Target FILAC Section: (\w+)/.exec(p.userPrompt);
        const sectionKey = match?.[1] ?? "FACTS";
        return {
          data: makeSectionLlmOutput(sectionKey),
          provider: "groq" as const,
          modelName: AI_CONFIG.groq.defaultModel,
          usage: { tokensIn: 150, tokensOut: 80 },
          durationMs: 10,
        };
      }),
    };

    const res = await harness.service.generateFilacSummary({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: provider,
    });

    // Stale checkpoint was NOT reused -> all 5 sections freshly generated
    expect(res.payload.generationMetrics.modelCalls).toBe(5);
    expect(res.payload.facts.summaryText).toBe("FACTS grounded summary text.");
  });

  it("preserves completed FILAC checkpoints on 429 failure, resumes only incomplete sections, and deduplicates completed summaries", async () => {
    const consolidated = makeConsolidated();
    const harness = buildFilacHarness({ phase33Consolidated: consolidated });

    let failOnApplication = true;
    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async (p) => {
        const match = /Target FILAC Section: (\w+)/.exec(p.userPrompt);
        const sectionKey = match?.[1] ?? "FACTS";
        if (sectionKey === "APPLICATION" && failOnApplication) {
          throw normalizeAIProviderError(
            Object.assign(new Error("rate_limit_exceeded"), { status: 429 }),
            "groq"
          );
        }
        return {
          data: makeSectionLlmOutput(sectionKey),
          provider: "groq" as const,
          modelName: AI_CONFIG.groq.defaultModel,
          usage: { tokensIn: 140, tokensOut: 70 },
          durationMs: 10,
        };
      }),
    };

    // First run fails at APPLICATION after FACTS, ISSUES, LAW checkpointed
    await expect(
      harness.service.generateFilacSummary({
        documentId: "doc-1",
        userId: "user-1",
        providerAdapter: provider,
      })
    ).rejects.toThrow();

    expect(harness.mergeChunkMetadataKeyForUser).toHaveBeenCalledTimes(3);

    // Resume after quota recovery: only APPLICATION and CONCLUSION execute (2 calls)
    failOnApplication = false;
    const resumed = await harness.service.generateFilacSummary({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: provider,
    });

    expect(resumed.deduplicated).toBe(false);
    expect(resumed.payload.generationMetrics.modelCalls).toBe(2);

    // Subsequent duplicate request returns cached COMPLETED summary with 0 LLM calls
    const deduped = await harness.service.generateFilacSummary({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: provider,
    });
    expect(deduped.deduplicated).toBe(true);
  });

  it("enforces model-aware segment checkpoint compatibility in hierarchical analysis", () => {
    const seg: AnalysisSegment = {
      segmentId: "seg-0",
      segmentOrder: 0,
      documentId: "doc-1",
      anchorChunkIndex: 0,
      unitIndices: [0],
      pageNumbers: [1],
      paragraphNumbers: [1],
      sectionHeadings: [],
      sourceReferences: [],
      overlapContext: "",
      content: "Sample segment",
      tokenCount: 10,
      segmentationVersion: "3.3.0",
      maxSegmentTokens: 2800,
      overlapTokens: 150,
      contentHash: "hash-a",
      fingerprint: "fp-a",
    };

    const savedSeg: SegmentAnalysisRecord = {
      segmentId: "seg-0",
      segmentOrder: 0,
      anchorChunkIndex: 0,
      status: "COMPLETED",
      findings: [],
      unresolvedQuestions: [],
      segmentSummary: "Summary",
      provider: "groq" as const,
      modelName: "openai/gpt-oss-120b",
      tokensIn: 100,
      tokensOut: 50,
      retryCount: 0,
      durationMs: 200,
      segmentationVersion: "3.3.0",
      maxSegmentTokens: 2800,
      overlapTokens: 150,
      contentHash: "hash-a",
      fingerprint: "fp-a",
    };

    expect(isSegmentCheckpointCompatible(savedSeg, seg, "openai/gpt-oss-120b")).toBe(true);
    expect(isSegmentCheckpointCompatible(savedSeg, seg, "different-model")).toBe(false);
  });

  it("normalizes Groq 429, 400, 413, 503, and timeout errors accurately", () => {
    expect(normalizeAIProviderError(Object.assign(new Error("rate limit"), { status: 429 }), "groq").code).toBe("AI_RATE_LIMITED");
    expect(normalizeAIProviderError(Object.assign(new Error("bad schema"), { status: 400 }), "groq").code).toBe("AI_PROVIDER_ERROR");
    expect(normalizeAIProviderError(Object.assign(new Error("too large"), { status: 413 }), "groq").code).toBe("AI_PAYLOAD_TOO_LARGE");
    expect(normalizeAIProviderError(Object.assign(new Error("unavailable"), { status: 503 }), "groq").retryable).toBe(true);
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    expect(normalizeAIProviderError(abortErr, "groq").code).toBe("AI_TIMEOUT");
  });

  it("benchmarks FILAC concurrency=1 vs concurrency=2 with mocked LLM latency", async () => {
    const consolidated = makeConsolidated();
    const delayMs = 40;

    const runBench = async (concurrency: number) => {
      const harness = buildFilacHarness({ phase33Consolidated: consolidated });
      const provider: AIProviderAdapter = {
        name: "groq",
        isAvailable: () => true,
        generateStructured: vi.fn(async (p) => {
          await new Promise((r) => setTimeout(r, delayMs));
          const match = /Target FILAC Section: (\w+)/.exec(p.userPrompt);
          const sectionKey = match?.[1] ?? "FACTS";
          return {
            data: makeSectionLlmOutput(sectionKey),
            provider: "groq" as const,
            modelName: AI_CONFIG.groq.defaultModel,
            usage: { tokensIn: 180, tokensOut: 90 },
            durationMs: delayMs,
          };
        }),
      };

      const t0 = performance.now();
      const res = await harness.service.generateFilacSummary({
        documentId: "doc-1",
        userId: "user-1",
        providerAdapter: provider,
        concurrency,
      });
      return {
        concurrency,
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        modelCalls: res.payload.generationMetrics.modelCalls,
      };
    };

    const seq = await runBench(1);
    const par2 = await runBench(2);

    console.info("PHASE_3_FILAC_CONCURRENCY_BENCHMARK:", JSON.stringify({ seq, par2 }));
    expect(seq.modelCalls).toBe(5);
    expect(par2.modelCalls).toBe(5);
    expect(par2.durationMs).toBeLessThan(seq.durationMs);
  });
});
