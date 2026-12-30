import crypto from "crypto";
import {
  getActiveEmbeddingDimensions,
  getActiveEmbeddingModel,
} from "@/lib/ai/config/ai-config";
import {
  getEmbeddingProvider,
  type EmbeddingProvider,
} from "@/lib/ai/embeddings/embedding-provider";
import { validateEmbeddingVector } from "@/lib/ai/embeddings/embedding.service";
import type {
  FilacSection,
  FilacSectionKey,
  FilacSummaryPayload,
} from "@/lib/ai/schemas/filac-summary.schema";
import type { ConsolidatedAnalysisResult } from "@/lib/ai/schemas/hierarchical-analysis.schema";
import {
  FILAC_CHUNK_INDEX_OFFSET,
  HYBRID_INDEX_VERSION,
} from "@/lib/ai/schemas/hybrid-rag.schema";
import type { AIProviderAdapter } from "@/lib/ai/types";
import { estimateTokenCount } from "@/lib/documents/chunker";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import type { UsageService } from "@/lib/services/usage.service";

export class HybridIndexingError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number) {
    super(message);
    this.name = "HybridIndexingError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface HybridIndexingResult {
  documentId: string;
  indexVersion: string;
  status: "COMPLETED" | "PARTIAL_FAILURE";
  filacItemsTotal: number;
  evidenceItemsTotal: number;
  embeddedCount: number;
  reusedCount: number;
  failedCount: number;
  embeddingApiCalls: number;
  estimatedEmbeddingTokens: number;
  durationMs: number;
}

export interface HybridIndexingDeps {
  documentRepository: DocumentRepository;
  jobRepository: SummarizationJobRepository;
  chunkRepository: DocumentChunkRepository;
  usageService?: UsageService;
}

function toRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export function normalizeTextForEmbedding(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function computeEmbeddingContentHash(params: {
  normalizedText: string;
  embeddingModel: string;
  embeddingDimensions: number;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      `${params.embeddingModel}:${params.embeddingDimensions}:${params.normalizedText}`
    )
    .digest("hex");
}

function formatFilacSectionForEmbedding(
  sectionKey: FilacSectionKey,
  section: FilacSection
): string {
  const claimLines = section.claims
    .map((c) => {
      const refs = c.evidenceReferences
        .map(
          (r) =>
            `p.${r.pageNumber}${r.paragraphNumber ? ` para.${r.paragraphNumber}` : ""}`
        )
        .join(", ");
      return `- [${c.attribution} | ${c.validationStatus}${refs ? ` | ${refs}` : ""}] ${c.statement}`;
    })
    .join("\n");

  return normalizeTextForEmbedding(
    `[FILAC:${sectionKey}] ${section.summaryText}${claimLines ? `\n${claimLines}` : ""}`
  );
}

/**
 * Indexes both knowledge collections into PostgreSQL/pgvector (`document_chunks`):
 * A. FILAC_KNOWLEDGE (Facts, Issues, Law, Application, Conclusion)
 * B. ORIGINAL_EVIDENCE (extracted & normalized judgment units)
 * Reuses existing READY embeddings when contentHash + model + dims match.
 */
export class HybridIndexingService {
  constructor(private readonly deps: HybridIndexingDeps) {}

  async getIndexingStatus(documentId: string, userId: string) {
    const doc = await this.deps.documentRepository.findByIdForUser(
      documentId,
      userId
    );
    if (!doc) {
      throw new HybridIndexingError(
        "Document not found.",
        "DOCUMENT_NOT_FOUND",
        404
      );
    }

    const chunks = this.deps.chunkRepository.listAllByDocumentForUser
      ? await this.deps.chunkRepository.listAllByDocumentForUser(
          doc.id,
          userId
        )
      : await this.deps.chunkRepository.listByDocumentForUser(
          doc.id,
          userId,
          5000
        );
    const filacChunks = chunks.filter(
      (c) => toRecord(c.metadata).collectionType === "FILAC_KNOWLEDGE"
    );
    const evidenceChunks = chunks.filter(
      (c) => toRecord(c.metadata).collectionType !== "FILAC_KNOWLEDGE"
    );

    const anchorMeta = toRecord(chunks[0]?.metadata);
    return {
      documentId: doc.id,
      indexVersion:
        (anchorMeta.phase35IndexStatus as { indexVersion?: string } | undefined)
          ?.indexVersion ?? null,
      filacReady: filacChunks.filter((c) => c.embeddingStatus === "READY").length,
      filacTotal: filacChunks.length,
      evidenceReady: evidenceChunks.filter((c) => c.embeddingStatus === "READY")
        .length,
      evidenceTotal: evidenceChunks.length,
      failedCount: chunks.filter((c) => c.embeddingStatus === "FAILED").length,
    };
  }

  async indexDocument(params: {
    documentId: string;
    userId: string;
    forceReindex?: boolean;
    batchSize?: number;
    providerAdapter?: AIProviderAdapter;
  }): Promise<HybridIndexingResult> {
    const startedAt = Date.now();
    const doc = await this.deps.documentRepository.findByIdForUser(
      params.documentId,
      params.userId
    );
    if (!doc) {
      throw new HybridIndexingError(
        "Document not found.",
        "DOCUMENT_NOT_FOUND",
        404
      );
    }

    // OCR limitation: block indexing of scanned/incomplete documents
    const latestJob = await this.deps.jobRepository.findLatestByDocumentForUser(
      doc.id,
      params.userId
    );
    if (
      latestJob?.status === "FAILED" &&
      latestJob.errorMessage?.startsWith("OCR_REQUIRED")
    ) {
      throw new HybridIndexingError(
        "Cannot index scanned PDF: OCR_REQUIRED. Optical character recognition is not yet enabled.",
        "OCR_REQUIRED_BLOCKED",
        422
      );
    }

    if (!doc.extractedText) {
      throw new HybridIndexingError(
        "Document extraction (Phase 3.2) must complete before indexing.",
        "EXTRACTION_REQUIRED",
        422
      );
    }

    const existingChunks = this.deps.chunkRepository.listAllByDocumentForUser
      ? await this.deps.chunkRepository.listAllByDocumentForUser(
          doc.id,
          params.userId
        )
      : await this.deps.chunkRepository.listByDocumentForUser(
          doc.id,
          params.userId,
          5000
        );
    if (existingChunks.length === 0) {
      throw new HybridIndexingError(
        "No extracted provenance chunks found for document.",
        "PROVENANCE_REQUIRED",
        422
      );
    }

    const anchorMeta = toRecord(existingChunks[0]?.metadata);
    const consolidated = anchorMeta.phase33Consolidated as
      | ConsolidatedAnalysisResult
      | undefined;
    const filacVersions = Array.isArray(anchorMeta.phase34FilacSummaries)
      ? (anchorMeta.phase34FilacSummaries as FilacSummaryPayload[])
      : [];
    const latestFilac = filacVersions[filacVersions.length - 1];

    if (!consolidated) {
      throw new HybridIndexingError(
        "Hierarchical analysis (Phase 3.3) must complete before indexing.",
        "HIERARCHICAL_ANALYSIS_REQUIRED",
        422
      );
    }
    if (!latestFilac || latestFilac.status !== "COMPLETED") {
      throw new HybridIndexingError(
        "FILAC summary generation (Phase 3.4) must complete before indexing.",
        "FILAC_REQUIRED",
        422
      );
    }

    const embeddingModel = getActiveEmbeddingModel();
    const embeddingDimensions = getActiveEmbeddingDimensions();

    // Ensure FILAC_KNOWLEDGE chunks exist in document_chunks (chunkIndex >= 100_000)
    const filacSectionMap: Array<[FilacSectionKey, FilacSection]> = [
      ["FACTS", latestFilac.facts],
      ["ISSUES", latestFilac.issues],
      ["LAW", latestFilac.law],
      ["APPLICATION", latestFilac.application],
      ["CONCLUSION", latestFilac.conclusion],
    ];

    const existingByIndex = new Map<number, DocumentChunkRecord>();
    for (const c of existingChunks) {
      existingByIndex.set(c.chunkIndex, c);
    }

    const newFilacInputs = [];
    for (let i = 0; i < filacSectionMap.length; i += 1) {
      const [sectionKey, section] = filacSectionMap[i]!;
      const chunkIndex = FILAC_CHUNK_INDEX_OFFSET + i;
      const content = formatFilacSectionForEmbedding(sectionKey, section);
      const contentHash = computeEmbeddingContentHash({
        normalizedText: content,
        embeddingModel,
        embeddingDimensions,
      });

      const findingIds = Array.from(
        new Set(
          section.claims.flatMap((c) =>
            c.evidenceReferences.map((r) => r.findingId)
          )
        )
      );
      const evidenceReferences = section.claims.flatMap(
        (c) => c.evidenceReferences
      );
      const firstPage = evidenceReferences[0]?.pageNumber ?? null;

      const filacMeta = {
        collectionType: "FILAC_KNOWLEDGE",
        documentId: doc.id,
        summaryId: latestFilac.summaryId,
        filacSection: sectionKey,
        findingIds,
        evidenceReferences,
        contentVersion: latestFilac.caseMetadata.summaryVersion,
        validationStatus: section.validationStatus,
        contentHash,
        indexVersion: HYBRID_INDEX_VERSION,
      };

      const existing = existingByIndex.get(chunkIndex);
      if (!existing) {
        newFilacInputs.push({
          documentId: doc.id,
          userId: params.userId,
          chunkIndex,
          pageNumber: firstPage,
          content,
          tokenCount: estimateTokenCount(content),
          metadata: filacMeta,
          embeddingModel,
          embeddingDimensions,
        });
      } else if (
        toRecord(existing.metadata).contentHash !== contentHash &&
        this.deps.chunkRepository.updateChunkMetadataForUser
      ) {
        await this.deps.chunkRepository.updateChunkMetadataForUser({
          chunkId: existing.id,
          userId: params.userId,
          metadata: filacMeta,
        });
      }
    }

    if (newFilacInputs.length > 0) {
      await this.deps.chunkRepository.createMany(newFilacInputs);
    }

    // Reload all chunks for this document
    const allChunks = this.deps.chunkRepository.listAllByDocumentForUser
      ? await this.deps.chunkRepository.listAllByDocumentForUser(
          doc.id,
          params.userId
        )
      : await this.deps.chunkRepository.listByDocumentForUser(
          doc.id,
          params.userId,
          5000
        );

    const chunksToEmbed: Array<{
      chunk: DocumentChunkRecord;
      normalizedContent: string;
      contentHash: string;
    }> = [];
    let reusedCount = 0;
    let filacItemsTotal = 0;
    let evidenceItemsTotal = 0;

    for (const chunk of allChunks) {
      const meta = toRecord(chunk.metadata);
      const isFilac =
        meta.collectionType === "FILAC_KNOWLEDGE" ||
        chunk.chunkIndex >= FILAC_CHUNK_INDEX_OFFSET;
      const expectedCollectionType = isFilac
        ? "FILAC_KNOWLEDGE"
        : "ORIGINAL_EVIDENCE";
      if (isFilac) filacItemsTotal += 1;
      else evidenceItemsTotal += 1;

      const normalizedContent = normalizeTextForEmbedding(chunk.content);
      const contentHash = computeEmbeddingContentHash({
        normalizedText: normalizedContent,
        embeddingModel,
        embeddingDimensions,
      });

      const hasValidEmbedding =
        !params.forceReindex &&
        chunk.embeddingStatus === "READY" &&
        meta.contentHash === contentHash &&
        chunk.embeddingModel === embeddingModel &&
        chunk.embeddingDimensions === embeddingDimensions;

      const hasValidCollectionMetadata =
        meta.collectionType === expectedCollectionType;

      if (hasValidEmbedding && hasValidCollectionMetadata) {
        reusedCount += 1;
      } else if (hasValidEmbedding && !hasValidCollectionMetadata) {
        // Valid existing embedding with missing/stale collection metadata: backfill metadata only
        if (this.deps.chunkRepository.updateChunkMetadataForUser) {
          await this.deps.chunkRepository.updateChunkMetadataForUser({
            chunkId: chunk.id,
            userId: params.userId,
            metadata: {
              ...meta,
              collectionType: expectedCollectionType,
              contentHash,
              indexVersion: HYBRID_INDEX_VERSION,
            },
          });
        }
        reusedCount += 1;
      } else {
        // Ensure ORIGINAL_EVIDENCE metadata tags are populated before embedding
        if (!isFilac && this.deps.chunkRepository.updateChunkMetadataForUser) {
          await this.deps.chunkRepository.updateChunkMetadataForUser({
            chunkId: chunk.id,
            userId: params.userId,
            metadata: {
              ...meta,
              collectionType: "ORIGINAL_EVIDENCE",
              contentHash,
              indexVersion: HYBRID_INDEX_VERSION,
            },
          });
        }
        chunksToEmbed.push({ chunk, normalizedContent, contentHash });
      }
    }

    const embedder: EmbeddingProvider | null = params.providerAdapter
      ? null
      : getEmbeddingProvider();
    if (
      chunksToEmbed.length > 0 &&
      !embedder &&
      !params.providerAdapter?.embedTexts
    ) {
      throw new HybridIndexingError(
        "Configured AI provider does not support text embeddings.",
        "EMBEDDING_UNSUPPORTED",
        500
      );
    }

    const anchorChunk0 = existingChunks[0];
    const persistQaStage = async (qaState: {
      status: "INDEXING" | "VALIDATING" | "READY" | "FAILED";
      errorMessage: string | null;
      filacItemsTotal?: number;
      evidenceItemsTotal?: number;
      embeddedCount?: number;
      failedCount?: number;
    }) => {
      if (!anchorChunk0) return;
      const payload = { ...qaState, updatedAt: new Date().toISOString() };
      if (this.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
        await this.deps.chunkRepository.mergeChunkMetadataKeyForUser({
          chunkId: anchorChunk0.id,
          userId: params.userId,
          key: "phase35QaState",
          value: payload,
        });
      } else if (this.deps.chunkRepository.updateChunkMetadataForUser) {
        const latestFirst = await this.deps.chunkRepository.listByDocumentForUser(
          doc.id,
          params.userId,
          1
        );
        await this.deps.chunkRepository.updateChunkMetadataForUser({
          chunkId: anchorChunk0.id,
          userId: params.userId,
          metadata: {
            ...toRecord(latestFirst[0]?.metadata ?? anchorMeta),
            phase35QaState: payload,
          },
        });
      }
    };

    await persistQaStage({ status: "INDEXING", errorMessage: null });

    const batchSize = Math.max(1, Math.min(params.batchSize ?? 16, 50));
    let embeddedCount = 0;
    let failedCount = 0;
    let embeddingApiCalls = 0;
    let estimatedEmbeddingTokens = 0;

    for (let i = 0; i < chunksToEmbed.length; i += batchSize) {
      const batch = chunksToEmbed.slice(i, i + batchSize);
      const texts = batch.map((b) => b.normalizedContent);
      estimatedEmbeddingTokens += texts.reduce(
        (sum, t) => sum + estimateTokenCount(t),
        0
      );

      let batchSucceeded = false;
      for (let attempt = 0; attempt <= 1 && !batchSucceeded; attempt += 1) {
        try {
          embeddingApiCalls += 1;
          let embeddings: number[][];
          let usedModelName: string;
          let usedDims: number;

          if (embedder) {
            embeddings = await embedder.embedDocuments(texts);
            usedModelName = embedder.modelName;
            usedDims = embedder.dimensions;
          } else {
            const res = await params.providerAdapter!.embedTexts!(texts);
            embeddings = res.embeddings;
            usedModelName = res.modelName;
            usedDims = res.dimensions;
          }

          const batchItems = batch.map((item, j) => {
            const vec = embeddings[j]!;
            validateEmbeddingVector(vec, usedDims);
            return {
              chunkId: item.chunk.id,
              embedding: vec,
              embeddingModel: usedModelName,
              embeddingDimensions: usedDims,
            };
          });

          if (this.deps.chunkRepository.updateChunkEmbeddingsBatchForUser) {
            await this.deps.chunkRepository.updateChunkEmbeddingsBatchForUser({
              userId: params.userId,
              documentId: doc.id,
              items: batchItems,
              batchSize: batchItems.length,
            });
            embeddedCount += batchItems.length;
          } else {
            for (const item of batchItems) {
              await this.deps.chunkRepository.updateChunkEmbedding({
                chunkId: item.chunkId,
                userId: params.userId,
                embedding: item.embedding,
                embeddingModel: item.embeddingModel,
                embeddingDimensions: item.embeddingDimensions,
              });
              embeddedCount += 1;
            }
          }
          batchSucceeded = true;
        } catch {
          if (attempt === 1) {
            for (const item of batch) {
              await this.deps.chunkRepository.markChunkEmbeddingFailed(
                item.chunk.id,
                params.userId
              );
              failedCount += 1;
            }
          }
        }
      }
    }

    if (this.deps.usageService && embeddingApiCalls > 0) {
      await this.deps.usageService.recordUsage({
        userId: params.userId,
        provider: embedder ? embedder.name : params.providerAdapter!.name,
        modelName: embeddingModel,
        tokensIn: estimatedEmbeddingTokens,
        tokensOut: 0,
      });
    }

    await persistQaStage({
      status: "VALIDATING",
      errorMessage: null,
      filacItemsTotal,
      evidenceItemsTotal,
      embeddedCount,
      failedCount,
    });

    const finalQaStatus = failedCount > 0 ? "FAILED" : "READY";
    if (
      existingChunks[0] &&
      this.deps.chunkRepository.mergeChunkMetadataKeyForUser
    ) {
      await this.deps.chunkRepository.mergeChunkMetadataKeyForUser({
        chunkId: existingChunks[0].id,
        userId: params.userId,
        key: "phase35IndexStatus",
        value: {
          indexVersion: HYBRID_INDEX_VERSION,
          status: failedCount > 0 ? "PARTIAL_FAILURE" : "COMPLETED",
          indexedAt: new Date().toISOString(),
          filacItemsTotal,
          evidenceItemsTotal,
        },
      });
    } else if (
      existingChunks[0] &&
      this.deps.chunkRepository.updateChunkMetadataForUser
    ) {
      const latestFirst = await this.deps.chunkRepository.listByDocumentForUser(
        doc.id,
        params.userId,
        1
      );
      await this.deps.chunkRepository.updateChunkMetadataForUser({
        chunkId: existingChunks[0].id,
        userId: params.userId,
        metadata: {
          ...toRecord(latestFirst[0]?.metadata ?? anchorMeta),
          phase35IndexStatus: {
            indexVersion: HYBRID_INDEX_VERSION,
            status: failedCount > 0 ? "PARTIAL_FAILURE" : "COMPLETED",
            indexedAt: new Date().toISOString(),
            filacItemsTotal,
            evidenceItemsTotal,
          },
        },
      });
    }

    await persistQaStage({
      status: finalQaStatus,
      errorMessage:
        failedCount > 0
          ? `${failedCount} chunk(s) failed embedding persistence.`
          : null,
      filacItemsTotal,
      evidenceItemsTotal,
      embeddedCount,
      failedCount,
    });

    return {
      documentId: doc.id,
      indexVersion: HYBRID_INDEX_VERSION,
      status: failedCount > 0 ? "PARTIAL_FAILURE" : "COMPLETED",
      filacItemsTotal,
      evidenceItemsTotal,
      embeddedCount,
      reusedCount,
      failedCount,
      embeddingApiCalls,
      estimatedEmbeddingTokens,
      durationMs: Date.now() - startedAt,
    };
  }
}
