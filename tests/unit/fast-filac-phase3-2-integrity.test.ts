import { describe, expect, it, vi } from "vitest";
import { AI_CONFIG } from "@/lib/ai/config/ai-config";
import type { AnalysisSegment } from "@/lib/ai/analysis/legal-segmenter";
import {
  analyzeLegalSegment,
  type SegmentAnalysisRecord,
} from "@/lib/ai/analysis/section-analyzer";
import { DocumentExtractionService } from "@/lib/services/document-extraction.service";
import type { ConsolidatedAnalysisResult } from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type { AIProviderAdapter } from "@/lib/ai/types";
import { AIProviderError } from "@/lib/ai/utils/provider-error";
import {
  canonicalSerialize,
  computeFilacInputFingerprint,
  FilacGenerationError,
  FilacGenerationService,
  isLengthTruncationError,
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
    consolidatedAt: "2026-12-29T00:00:00.000Z",
    findings: [
      {
        findingId: "seg-0:f:0",
        category: "FACTS",
        attribution: "PROCEDURAL_RECORD",
        statement: "Appellant filed suit in 2024.",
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
        statement: "Whether limitation bars recovery.",
        sourceLocations: [
          { sourceSegmentId: "seg-0", pageNumber: 1, paragraphNumber: 2, sectionHeading: null, supportingPassage: "limitation" },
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
        statement: "Section 73 of the Contract Act applies.",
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
        statement: "Limitation clause does not cover wilful default.",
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
        statement: "Appeal allowed.",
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
    summaryText: `${sectionKey} grounded summary.`,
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

function buildHarness(options?: {
  ownerUserId?: string;
  initialJob?: SummarizationJobRecord | null;
}) {
  const ownerUserId = options?.ownerUserId ?? "user-1";
  const consolidated = makeConsolidated();
  const anchorChunk: DocumentChunkRecord = {
    id: "chunk-0",
    documentId: "doc-1",
    userId: ownerUserId,
    chunkIndex: 0,
    pageNumber: 1,
    content: "Judgment text.",
    tokenCount: 10,
    metadata: { phase33Consolidated: consolidated },
    embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
    embeddingDimensions: 768,
    embeddingStatus: "READY",
    createdAt: new Date(),
  };

  let activeJob: SummarizationJobRecord | null = options?.initialJob ?? null;
  let jobCounter = 0;

  const docRepo: DocumentRepository = {
    findByIdForUser: vi.fn(async (id, userId) =>
      id === "doc-1" && userId === ownerUserId
        ? {
            id: "doc-1",
            userId: ownerUserId,
            fileName: "judgment.pdf",
            mimeType: "application/pdf",
            byteSize: 1000,
            sha256Hash: "sha-doc-1",
            storagePath: `${ownerUserId}/documents/doc-1/judgment.pdf`,
            status: "COMPLETED",
            extractedText: "Judgment text.",
            pageCount: 3,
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

  const jobRepo: SummarizationJobRepository = {
    findByIdForUser: vi.fn(async () => activeJob),
    findLatestByDocumentForUser: vi.fn(async () => activeJob),
    create: vi.fn(),
    updateStatusForUser: vi.fn(async (p) => {
      if (activeJob && activeJob.id === p.id && activeJob.userId === p.userId) {
        activeJob = { ...activeJob, status: p.status, updatedAt: new Date() };
      }
      return activeJob;
    }),
    claimOrCreateProcessingJobForUser: vi.fn(async (p) => {
      if (
        activeJob &&
        activeJob.documentId === p.documentId &&
        activeJob.userId === p.userId &&
        activeJob.status === "PROCESSING" &&
        activeJob.updatedAt >= p.staleCutoff
      ) {
        return { claimed: false, job: activeJob };
      }
      jobCounter += 1;
      activeJob = {
        id: `job-${jobCounter}`,
        userId: p.userId,
        documentId: p.documentId,
        status: "PROCESSING",
        aiProvider: p.aiProvider,
        modelName: p.modelName,
        targetWordCount: null,
        errorMessage: null,
        startedAt: new Date(),
        completedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      return { claimed: true, job: activeJob };
    }),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
  };

  const chunkRepo: DocumentChunkRepository = {
    createMany: vi.fn(async () => 0),
    updateChunkEmbedding: vi.fn(async () => {}),
    markChunkEmbeddingFailed: vi.fn(async () => {}),
    mergeChunkMetadataKeyForUser: vi.fn(async (p) => {
      anchorChunk.metadata = {
        ...(anchorChunk.metadata as Record<string, unknown>),
        [p.key]: p.value,
      };
    }),
    updateChunkMetadataForUser: vi.fn(async (p) => {
      anchorChunk.metadata = p.metadata;
    }),
    listByDocumentForUser: vi.fn(async () => [anchorChunk]),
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
    getActiveJob: () => activeJob,
    service: new FilacGenerationService({
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
      summaryRepository: summaryRepo,
    }),
  };
}

describe("Phase 3.2 — Checkpoint Integrity & FILAC Completeness Corrections", () => {
  it("produces deterministic canonical fingerprints sensitive to sourceLocations, promptHash, reasoningEffort, and outputBudget", () => {
    expect(canonicalSerialize({ b: 2, a: 1 })).toBe(canonicalSerialize({ a: 1, b: 2 }));

    const base = computeFilacInputFingerprint({
      consolidated: makeConsolidated(),
      provider: "groq",
      modelName: "openai/gpt-oss-120b",
      documentSha256: "sha-1",
    });

    // Changed sourceLocations (pageNumber)
    const changedLoc = makeConsolidated();
    changedLoc.findings[0]!.sourceLocations[0]!.pageNumber = 99;
    expect(
      computeFilacInputFingerprint({
        consolidated: changedLoc,
        provider: "groq",
        modelName: "openai/gpt-oss-120b",
        documentSha256: "sha-1",
      })
    ).not.toBe(base);

    // Changed prompt hash
    expect(
      computeFilacInputFingerprint({
        consolidated: makeConsolidated(),
        provider: "groq",
        modelName: "openai/gpt-oss-120b",
        documentSha256: "sha-1",
        systemPromptHash: "new-prompt-hash",
      })
    ).not.toBe(base);

    // Changed reasoning effort
    expect(
      computeFilacInputFingerprint({
        consolidated: makeConsolidated(),
        provider: "groq",
        modelName: "openai/gpt-oss-120b",
        documentSha256: "sha-1",
        reasoningEffort: "medium",
      })
    ).not.toBe(base);

    // Changed output budget
    expect(
      computeFilacInputFingerprint({
        consolidated: makeConsolidated(),
        provider: "groq",
        modelName: "openai/gpt-oss-120b",
        documentSha256: "sha-1",
        maxOutputTokens: 3072,
      })
    ).not.toBe(base);
  });

  it("recovers from 2560-token truncation using 3072-token and 4096-token fallbacks without re-running completed sections", async () => {
    const harness = buildHarness();
    const observedBudgets: Array<{ section: string; maxOutputTokens?: number }> = [];

    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async (p) => {
        const sectionKey = /Target FILAC Section: (\w+)/.exec(p.userPrompt)?.[1] ?? "FACTS";
        const budget = p.options?.maxOutputTokens;
        observedBudgets.push({ section: sectionKey, maxOutputTokens: budget });

        if (sectionKey === "FACTS" && budget === 2560) {
          throw new AIProviderError({
            provider: "groq",
            code: "AI_INVALID_RESPONSE",
            statusCode: 502,
            message: 'Provider "groq" truncated the structured JSON response at max_tokens.',
            retryable: false,
          });
        }
        if (sectionKey === "APPLICATION" && (budget === 2560 || budget === 3072)) {
          throw new AIProviderError({
            provider: "groq",
            code: "AI_INVALID_RESPONSE",
            statusCode: 502,
            message: 'Provider "groq" truncated the structured JSON response at max_tokens.',
            retryable: false,
          });
        }

        return {
          data: makeSectionLlmOutput(sectionKey),
          provider: "groq" as const,
          modelName: AI_CONFIG.groq.defaultModel,
          usage: { tokensIn: 180, tokensOut: 120 },
          durationMs: 10,
        };
      }),
    };

    const res = await harness.service.generateFilacSummary({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: provider,
    });

    expect(res.payload.status).toBe("COMPLETED");
    expect(res.payload.generationMetrics.modelCalls).toBe(5);
    expect(res.payload.generationMetrics.retryCount).toBe(3);
    expect(observedBudgets).toEqual([
      { section: "FACTS", maxOutputTokens: 2560 },
      { section: "FACTS", maxOutputTokens: 3072 },
      { section: "ISSUES", maxOutputTokens: 2560 },
      { section: "LAW", maxOutputTokens: 2560 },
      { section: "APPLICATION", maxOutputTokens: 2560 },
      { section: "APPLICATION", maxOutputTokens: 3072 },
      { section: "APPLICATION", maxOutputTokens: 4096 },
      { section: "CONCLUSION", maxOutputTokens: 2560 },
    ]);
  });

  it("fails cleanly when 4096-token fallback is exhausted and does not treat unrelated 400 or invalid JSON as truncation", async () => {
    expect(
      isLengthTruncationError(
        new AIProviderError({
          provider: "groq",
          code: "AI_PROVIDER_ERROR",
          statusCode: 400,
          message: "HTTP 400: Invalid json_schema property.",
          retryable: false,
        })
      )
    ).toBe(false);

    const harness = buildHarness();
    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async () => {
        throw new AIProviderError({
          provider: "groq",
          code: "AI_INVALID_RESPONSE",
          statusCode: 502,
          message: 'Provider "groq" truncated the structured JSON response at max_tokens.',
          retryable: false,
        });
      }),
    };

    await expect(
      harness.service.generateFilacSummary({
        documentId: "doc-1",
        userId: "user-1",
        providerAdapter: provider,
      })
    ).rejects.toThrow("truncated");
    expect(provider.generateStructured).toHaveBeenCalledTimes(3); // 2560, 3072, 4096
  });

  it("prevents concurrent duplicate FILAC jobs, recovers expired locks, and enforces cross-user isolation", async () => {
    const activeLockHarness = buildHarness({
      initialJob: {
        id: "job-active",
        userId: "user-1",
        documentId: "doc-1",
        status: "PROCESSING",
        aiProvider: "groq",
        modelName: "openai/gpt-oss-120b",
        targetWordCount: null,
        errorMessage: null,
        startedAt: new Date(),
        completedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });

    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async (p) => {
        const sectionKey = /Target FILAC Section: (\w+)/.exec(p.userPrompt)?.[1] ?? "FACTS";
        return {
          data: makeSectionLlmOutput(sectionKey),
          provider: "groq" as const,
          modelName: AI_CONFIG.groq.defaultModel,
          usage: { tokensIn: 100, tokensOut: 50 },
          durationMs: 5,
        };
      }),
    };

    // Active lock -> 409 FILAC_IN_PROGRESS
    await expect(
      activeLockHarness.service.generateFilacSummary({
        documentId: "doc-1",
        userId: "user-1",
        providerAdapter: provider,
      })
    ).rejects.toMatchObject({ code: "FILAC_IN_PROGRESS", statusCode: 409 });

    // Cross-user isolation -> 404 DOCUMENT_NOT_FOUND
    await expect(
      activeLockHarness.service.generateFilacSummary({
        documentId: "doc-1",
        userId: "user-2",
        providerAdapter: provider,
      })
    ).rejects.toBeInstanceOf(FilacGenerationError);

    // Expired lock -> recovered and completes
    const expiredHarness = buildHarness({
      initialJob: {
        id: "job-expired",
        userId: "user-1",
        documentId: "doc-1",
        status: "PROCESSING",
        aiProvider: "groq",
        modelName: "openai/gpt-oss-120b",
        targetWordCount: null,
        errorMessage: null,
        startedAt: new Date(Date.now() - 300_000),
        completedAt: null,
        createdAt: new Date(Date.now() - 300_000),
        updatedAt: new Date(Date.now() - 300_000),
      },
    });

    const recovered = await expiredHarness.service.generateFilacSummary({
      documentId: "doc-1",
      userId: "user-1",
      providerAdapter: provider,
    });
    expect(recovered.payload.status).toBe("COMPLETED");
  });

  it("validates model compatibility for custom adapters with modelName", () => {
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
      content: "Sample",
      tokenCount: 5,
      segmentationVersion: "3.3.0",
      maxSegmentTokens: 2800,
      overlapTokens: 150,
      contentHash: "h1",
      fingerprint: "fp1",
    };
    const saved: SegmentAnalysisRecord = {
      segmentId: "seg-0",
      segmentOrder: 0,
      anchorChunkIndex: 0,
      status: "COMPLETED",
      findings: [],
      unresolvedQuestions: [],
      segmentSummary: "Sum",
      provider: "groq",
      modelName: "custom-model-v1",
      tokensIn: 10,
      tokensOut: 5,
      retryCount: 0,
      durationMs: 10,
      segmentationVersion: "3.3.0",
      maxSegmentTokens: 2800,
      overlapTokens: 150,
      contentHash: "h1",
      fingerprint: "fp1",
    };
    expect(isSegmentCheckpointCompatible(saved, seg, "custom-model-v1")).toBe(true);
    expect(isSegmentCheckpointCompatible(saved, seg, "custom-model-v2")).toBe(false);
  });

  it("retries Groq HTTP 400 json_validate_failed inside analyzeLegalSegment with concise-findings hint", async () => {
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
      content: "[CURRENT SEGMENT]\n[Page 1, Para 1] The Court allowed the appeal.",
      tokenCount: 20,
      segmentationVersion: "3.3.0",
      maxSegmentTokens: 2800,
      overlapTokens: 150,
      contentHash: "h1",
      fingerprint: "fp1",
    };

    let calls = 0;
    const provider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          throw new AIProviderError({
            provider: "groq",
            code: "AI_PROVIDER_ERROR",
            statusCode: 400,
            message: "HTTP 400: json_validate_failed: Failed to validate JSON.",
            retryable: false,
          });
        }
        return {
          data: {
            findings: [
              {
                findingId: "f-0",
                category: "INTERIM_OR_FINAL_DECISIONS",
                attribution: "JUDICIAL_FINDING",
                statement: "The Court allowed the appeal.",
                pageNumber: 1,
                paragraphNumber: 1,
                sectionHeading: null,
                supportingPassage: "The Court allowed the appeal.",
                sourceSegmentId: "seg-0",
                confidence: "HIGH",
                verificationStatus: "VERIFIED_SOURCE",
              },
            ],
            unresolvedQuestions: [],
            segmentSummary: "Appeal allowed.",
          },
          provider: "groq" as const,
          modelName: "openai/gpt-oss-120b",
          usage: { tokensIn: 100, tokensOut: 60 },
          durationMs: 10,
        };
      }),
    };

    const res = await analyzeLegalSegment({
      segment: seg,
      totalPageCount: 1,
      providerAdapter: provider,
      maxValidationRetries: 1,
    });

    expect(calls).toBe(2);
    expect(res.status).toBe("COMPLETED");
    expect(res.retryCount).toBe(1);
    expect(res.findings).toHaveLength(1);
  });

  it("preserves existing extracted chunks and checkpoints when latest job is a FAILED analysis job", async () => {
    const deleteByDocumentForUser = vi.fn(async () => 0);
    const existingChunk: DocumentChunkRecord = {
      id: "chunk-0",
      documentId: "doc-1",
      userId: "user-1",
      chunkIndex: 0,
      pageNumber: 1,
      content: "Extracted page 1",
      tokenCount: 5,
      metadata: { phase33Segment: { status: "COMPLETED" } },
      embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      embeddingDimensions: 768,
      embeddingStatus: "READY",
      createdAt: new Date(),
    };

    const extraction = new DocumentExtractionService({
      documentRepository: {
        findByIdForUser: vi.fn(async () => ({
          id: "doc-1",
          userId: "user-1",
          fileName: "case.pdf",
          mimeType: "application/pdf",
          byteSize: 1000,
          sha256Hash: "sha-1",
          storagePath: "user-1/documents/doc-1/case.pdf",
          status: "COMPLETED",
          extractedText: "Extracted page 1",
          pageCount: 77,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        findByHashForUser: vi.fn(async () => null),
        listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
        create: vi.fn(),
        updateExtractionForUser: vi.fn(),
        deleteForUser: vi.fn(),
      },
      jobRepository: {
        findByIdForUser: vi.fn(async () => null),
        findLatestByDocumentForUser: vi.fn(async () => ({
          id: "job-failed-analysis",
          userId: "user-1",
          documentId: "doc-1",
          status: "FAILED" as const,
          aiProvider: "groq",
          modelName: "openai/gpt-oss-120b",
          targetWordCount: null,
          errorMessage: "PARTIAL_FAILURE",
          startedAt: new Date(),
          completedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
        create: vi.fn(),
        updateStatusForUser: vi.fn(),
        listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
      },
      chunkRepository: {
        createMany: vi.fn(async () => 0),
        updateChunkEmbedding: vi.fn(async () => {}),
        markChunkEmbeddingFailed: vi.fn(async () => {}),
        listByDocumentForUser: vi.fn(async () => [existingChunk]),
        listAllByDocumentForUser: vi.fn(async () => [existingChunk]),
        deleteByDocumentForUser,
        similaritySearch: vi.fn(async () => []),
      },
      storage: {
        isConfigured: () => true,
        uploadPrivateBuffer: vi.fn(),
        downloadPrivateBuffer: vi.fn(),
        getSignedDownloadUrl: vi.fn(),
        deleteObject: vi.fn(),
      },
    });

    const out = await extraction.extractDocument({
      documentId: "doc-1",
      userId: "user-1",
    });

    expect(out.deduplicated).toBe(true);
    expect(out.provenanceUnitCount).toBe(1);
    expect(deleteByDocumentForUser).not.toHaveBeenCalled();
  });
});
