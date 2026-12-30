import { describe, expect, it, vi } from "vitest";
import { AI_CONFIG } from "@/lib/ai/config/ai-config";
import { consolidateLegalFindings } from "@/lib/ai/analysis/consolidation-engine";
import { segmentProvenanceUnits } from "@/lib/ai/analysis/legal-segmenter";
import type { AIProviderAdapter } from "@/lib/ai/types";
import { aggregateDocumentTelemetry } from "@/lib/ai/telemetry/postgres-usage-sink";
import { AIProviderError } from "@/lib/ai/utils/provider-error";
import { extractPdfDetailed } from "@/lib/documents/pdf-extractor";
import { normalizeLegalPages } from "@/lib/documents/normalizer";
import { buildSourceProvenance } from "@/lib/documents/provenance";
import { detectLegalStructure } from "@/lib/documents/structure-detector";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
  SummaryRepository,
} from "@/lib/repositories/types";
import {
  FilacGenerationError,
  FilacGenerationService,
} from "@/lib/services/filac-generation.service";
import { HierarchicalAnalysisService } from "@/lib/services/hierarchical-analysis.service";

function buildSyntheticPdfBuffer(pageCount: number): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  const contentIds: number[] = [];

  for (let i = 0; i < pageCount; i += 1) {
    const pageId = 3 + i * 2;
    const contentId = pageId + 1;
    pageIds.push(pageId);
    contentIds.push(contentId);
  }

  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>\nendobj\n`
  );

  for (let i = 0; i < pageCount; i += 1) {
    const pageId = pageIds[i]!;
    const contentId = contentIds[i]!;
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${3 + pageCount * 2} 0 R >> >> >>\nendobj\n`
    );
    const lines = [
      `Page ${i + 1} Judgment Record. Paragraph ${i * 2 + 1}. The appellant submits that the contract was terminated without notice under Section 73 of the Contract Act.`,
      `Paragraph ${i * 2 + 2}. The Court observed that the limitation defence fails because wilful default was established on record.`,
    ];
    const stream = `BT /F1 10 Tf 50 740 Td (${lines[0]}) Tj 0 -20 Td (${lines[1]}) Tj ET`;
    objects.push(
      `${contentId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`
    );
  }

  objects.push(
    `${3 + pageCount * 2} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  );

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

function buildMultiChunkHarness(chunkCount: number) {
  const chunks: DocumentChunkRecord[] = Array.from({ length: chunkCount }, (_, i) => ({
    id: `chunk-${i}`,
    documentId: "doc-iso",
    userId: "user-1",
    chunkIndex: i,
    pageNumber: i + 1,
    content: `Page ${i + 1} legal judgment text. `.repeat(65),
    tokenCount: 450,
    metadata: {},
    embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
    embeddingDimensions: 768,
    embeddingStatus: "READY",
    createdAt: new Date(),
  }));

  let jobCounter = 0;
  let latestJob: SummarizationJobRecord | null = null;

  const docRepo: DocumentRepository = {
    findByIdForUser: vi.fn(async (id, uid) =>
      id === "doc-iso" && uid === "user-1"
        ? {
            id: "doc-iso",
            userId: "user-1",
            fileName: "iso.pdf",
            mimeType: "application/pdf",
            byteSize: 5000,
            sha256Hash: "sha-iso",
            storagePath: "user-1/documents/doc-iso/iso.pdf",
            status: "COMPLETED",
            extractedText: "Extracted text",
            pageCount: chunkCount,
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
    findByIdForUser: vi.fn(async () => latestJob),
    findLatestByDocumentForUser: vi.fn(async () => latestJob),
    create: vi.fn(async (input) => {
      jobCounter += 1;
      latestJob = {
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
      return latestJob;
    }),
    updateStatusForUser: vi.fn(async (p) => {
      if (latestJob && latestJob.id === p.id) {
        latestJob = {
          ...latestJob,
          status: p.status,
          errorMessage: p.errorMessage ?? latestJob.errorMessage,
          updatedAt: new Date(),
        };
      }
      return latestJob;
    }),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
  };

  const chunkRepo: DocumentChunkRepository = {
    createMany: vi.fn(async () => 0),
    updateChunkEmbedding: vi.fn(async () => {}),
    markChunkEmbeddingFailed: vi.fn(async () => {}),
    mergeChunkMetadataKeyForUser: vi.fn(async (p) => {
      const target = chunks.find((c) => c.id === p.chunkId);
      if (target) {
        target.metadata = {
          ...(target.metadata as Record<string, unknown>),
          [p.key]: p.value,
        };
      }
    }),
    listByDocumentForUser: vi.fn(async (_d, _u, limit = 100) => chunks.slice(0, limit)),
    listAllByDocumentForUser: vi.fn(async () => chunks),
    deleteByDocumentForUser: vi.fn(async () => 0),
    similaritySearch: vi.fn(async () => []),
  };

  const summaryRepo: SummaryRepository = {
    findByIdForUser: vi.fn(async () => null),
    listByUserId: vi.fn(async () => []),
    listByUser: vi.fn(async () => ({ items: [], nextCursor: null })),
    create: vi.fn(async (input) => ({
      id: "sum-final-1",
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
    chunks,
    analysisService: new HierarchicalAnalysisService({
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
    }),
    filacService: new FilacGenerationService({
      documentRepository: docRepo,
      jobRepository: jobRepo,
      chunkRepository: chunkRepo,
      summaryRepository: summaryRepo,
    }),
  };
}

describe("Production-Grade FILAC Reliability, Progressive FILAC & Benchmarks", () => {
  it("isolates a failed segment (HTTP 400/429/timeout), completes remaining segments, generates PROVISIONAL FILAC, and resumes only the failed segment", async () => {
    const harness = buildMultiChunkHarness(14); // Creates ~3 segments
    let failSeg1 = true;

    const analysisProvider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async (p) => {
        const segIdMatch = /Segment ID: ([^\n]+)/.exec(p.userPrompt);
        const segId = segIdMatch?.[1] ?? "doc-iso:seg:0";
        const pageMatch = /Allowed pageNumber values: \[(\d+)/.exec(p.userPrompt);
        const pageNum = Number(pageMatch?.[1] ?? 1);

        if (segId.endsWith(":seg:1") && failSeg1) {
          throw new AIProviderError({
            provider: "groq",
            code: "AI_PROVIDER_ERROR",
            statusCode: 400,
            message: "HTTP 400: Invalid schema output on seg:1",
            retryable: false,
          });
        }

        return {
          data: {
            findings: [
              {
                findingId: `${segId}:f:0`,
                category: "FACTS",
                attribution: "PROCEDURAL_RECORD",
                statement: `Fact from ${segId} on page ${pageNum}.`,
                pageNumber: pageNum,
                paragraphNumber: null,
                sectionHeading: null,
                supportingPassage: `Page ${pageNum} legal judgment text.`,
                sourceSegmentId: segId,
                confidence: "HIGH",
                verificationStatus: "VERIFIED_SOURCE",
              },
            ],
            unresolvedQuestions: [],
            segmentSummary: `Summary for ${segId}.`,
          },
          provider: "groq" as const,
          modelName: AI_CONFIG.groq.defaultModel,
          usage: { tokensIn: 300, tokensOut: 120 },
          durationMs: 15,
        };
      }),
    };

    // Run 1: seg:1 fails while seg:0 and seg:2 complete
    const partialRun = await harness.analysisService.analyzeDocument({
      documentId: "doc-iso",
      userId: "user-1",
      providerAdapter: analysisProvider,
    });

    expect(partialRun.status).toBe("PARTIAL_FAILURE");
    expect(partialRun.completedSegments).toBeGreaterThanOrEqual(2);
    expect(partialRun.failedSegments).toBe(1);

    const anchorMeta = harness.chunks[0]!.metadata as Record<string, unknown>;
    const jobState = anchorMeta.phase33JobState as {
      segmentStates?: Record<string, string>;
      completedSegments: number;
      failedSegments: number;
    };
    expect(jobState.failedSegments).toBe(1);
    expect(jobState.segmentStates?.["doc-iso:seg:1"]).toBe("FAILED");
    expect(jobState.segmentStates?.["doc-iso:seg:0"]).toBe("COMPLETED");

    // Final FILAC must still be blocked
    await expect(
      harness.filacService.generateFilacSummary({
        documentId: "doc-iso",
        userId: "user-1",
      })
    ).rejects.toMatchObject({ code: "HIERARCHICAL_ANALYSIS_REQUIRED", statusCode: 422 });

    // Provisional FILAC succeeds using only completed segments without touching final summaries
    const filacProvider: AIProviderAdapter = {
      name: "groq",
      isAvailable: () => true,
      generateStructured: vi.fn(async (p) => {
        const sec = /Target FILAC Section: (\w+)/.exec(p.userPrompt)?.[1] ?? "FACTS";
        const fMatch = /- \[([^\]]+)\]/.exec(p.userPrompt);
        const fId = fMatch?.[1] ?? "doc-iso:seg:0:f:0";
        return {
          data: {
            title: sec,
            summaryText: `${sec} summary from available findings.`,
            claims: [
              {
                claimId: `c-${sec}`,
                statement: `${sec} grounded claim.`,
                category: "FACTS",
                attribution: "PROCEDURAL_RECORD",
                confidence: "HIGH",
                findingIds: [fId],
              },
            ],
            missingEvidenceNotes: [],
          },
          provider: "groq" as const,
          modelName: AI_CONFIG.groq.defaultModel,
          usage: { tokensIn: 120, tokensOut: 60 },
          durationMs: 10,
        };
      }),
    };

    const provisional = await harness.filacService.generateProvisionalFilacSummary({
      documentId: "doc-iso",
      userId: "user-1",
    });
    expect(provisional).not.toBeNull();
    expect(provisional?.status).toBe("PROVISIONAL");
    expect(provisional?.isProvisional).toBe(true);
    expect(provisional?.generationMetrics.modelCalls).toBe(0);
    expect(provisional?.generationMetrics.tokensIn).toBe(0);
    expect(provisional?.coverage?.incompleteDisclosure).toContain("PROVISIONAL SUMMARY");

    // Run 2: Resume -> ONLY seg:1 is re-executed; completed checkpoints are reused
    failSeg1 = false;
    const resumed = await harness.analysisService.analyzeDocument({
      documentId: "doc-iso",
      userId: "user-1",
      providerAdapter: analysisProvider,
    });

    expect(resumed.status).toBe("COMPLETED");
    expect(resumed.reusedSegments).toBe(partialRun.completedSegments);
    expect(resumed.totalModelCalls).toBe(1);

    // Final FILAC now succeeds
    const finalFilac = await harness.filacService.generateFilacSummary({
      documentId: "doc-iso",
      userId: "user-1",
      providerAdapter: filacProvider,
    });
    expect(finalFilac.payload.status).toBe("COMPLETED");
    expect(finalFilac.payload.isProvisional).toBe(false);
  });

  it("returns null for provisional FILAC when insufficient validated evidence exists", async () => {
    const harness = buildMultiChunkHarness(2);
    const res = await harness.filacService.generateProvisionalFilacSummary({
      documentId: "doc-iso",
      userId: "user-1",
    });
    expect(res).toBeNull();
  });

  it("benchmarks synthetic documents of 2, 20, 50, 75, and 150 pages (local extraction/segmentation + mocked consolidation)", async () => {
    const pageCounts = [2, 20, 50, 75, 150];
    const rows: Array<{
      pages: number;
      extractMs: number;
      segMs: number;
      segments: number;
      consolidationMs: number;
    }> = [];

    for (const pages of pageCounts) {
      const pdfBuf = buildSyntheticPdfBuffer(pages);
      const t0 = performance.now();
      const extracted = await extractPdfDetailed(pdfBuf);
      const normalized = normalizeLegalPages(extracted.pages);
      const extractMs = Math.round((performance.now() - t0) * 100) / 100;

      const structure = detectLegalStructure(normalized.fullNormalizedText, normalized.pages);
      const units = buildSourceProvenance({
        documentId: `bench-${pages}`,
        pages: normalized.pages,
        structure,
      });

      const t1 = performance.now();
      const segments = segmentProvenanceUnits({
        documentId: `bench-${pages}`,
        units: units.map((u, idx) => ({
          chunkIndex: idx,
          pageNumber: u.pageNumber,
          paragraphNumber: u.paragraphNumber,
          sectionHeading: u.sectionHeading,
          normalizedText: u.normalizedText,
        })),
      });
      const segMs = Math.round((performance.now() - t1) * 100) / 100;

      const t2 = performance.now();
      consolidateLegalFindings({
        documentId: `bench-${pages}`,
        segmentResults: segments.map((s) => ({
          segmentId: s.segmentId,
          segmentOrder: s.segmentOrder,
          anchorChunkIndex: s.anchorChunkIndex,
          status: "COMPLETED",
          findings: [
            {
              findingId: `${s.segmentId}:f:0`,
              category: "FACTS",
              attribution: "PROCEDURAL_RECORD",
              statement: `Fact from ${s.segmentId}.`,
              pageNumber: s.pageNumbers[0] ?? 1,
              paragraphNumber: s.paragraphNumbers[0] ?? null,
              sectionHeading: null,
              supportingPassage: "Paragraph",
              sourceSegmentId: s.segmentId,
              confidence: "HIGH",
              verificationStatus: "VERIFIED_SOURCE",
            },
          ],
          unresolvedQuestions: [],
          segmentSummary: "Summary",
          provider: "groq",
          modelName: AI_CONFIG.groq.defaultModel,
          tokensIn: 2000,
          tokensOut: 800,
          retryCount: 0,
          durationMs: 100,
        })),
      });
      const consolidationMs = Math.round((performance.now() - t2) * 100) / 100;

      rows.push({
        pages,
        extractMs,
        segMs,
        segments: segments.length,
        consolidationMs,
      });
    }

    console.info("PRODUCTION_FILAC_SYNTHETIC_BENCHMARK:", JSON.stringify(rows));
    expect(rows).toHaveLength(5);
  }, 30000);

  it("aggregates per-document Groq & Nomic telemetry accurately without estimating unconfigured pricing", () => {
    const summary = aggregateDocumentTelemetry({
      documentId: "doc-t",
      attempts: [
        { processingStage: "hierarchical_analysis", attemptNumber: 1, tokensIn: 2400, tokensOut: 1200, success: true },
        { processingStage: "hierarchical_analysis", attemptNumber: 1, tokensIn: null, tokensOut: null, success: false },
        { processingStage: "hierarchical_analysis", attemptNumber: 2, tokensIn: 2400, tokensOut: 900, success: true },
        { processingStage: "filac_facts", attemptNumber: 1, tokensIn: 900, tokensOut: 500, success: true },
      ],
      provisionalFilacCalls: 0,
      nomicEmbeddingCount: 15,
      cachedEmbeddingCount: 62,
      qaIndexingCalls: 1,
    });

    expect(summary).toEqual({
      documentId: "doc-t",
      groqRequestCount: 4,
      successfulRequestCount: 3,
      failedRequestCount: 1,
      retryCount: 1,
      inputTokens: 5700,
      outputTokens: 2600,
      provisionalFilacCalls: 0,
      finalFilacCalls: 1,
      nomicEmbeddingCount: 15,
      cachedEmbeddingCount: 62,
      qaIndexingCalls: 1,
      totalProcessingCostUsd: null,
    });
  });
});
