import {
  consolidateLegalFindings,
  CONSOLIDATION_VERSION,
} from "@/lib/ai/analysis/consolidation-engine";
import {
  segmentProvenanceUnits,
  type AnalysisSegment,
  type ProvenanceUnitInput,
  type SegmentationOptions,
} from "@/lib/ai/analysis/legal-segmenter";
import {
  analyzeLegalSegment,
  SEGMENT_CHECKPOINT_VERSION,
  type SegmentAnalysisRecord,
  type SegmentExecutionState,
} from "@/lib/ai/analysis/section-analyzer";
import {
  AI_CONFIG,
  getDefaultChatModel,
} from "@/lib/ai/config/ai-config";
import type { ConsolidatedAnalysisResult } from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type { AIProviderAdapter, AIProviderName } from "@/lib/ai/types";
import { getGroqRateLimitController } from "@/lib/ai/providers/groq-rate-limiter";
import { AIProviderError } from "@/lib/ai/utils/provider-error";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import type { UsageService } from "@/lib/services/usage.service";

export const HIERARCHICAL_ANALYSIS_VERSION = CONSOLIDATION_VERSION;
export const DEFAULT_ANALYSIS_CONCURRENCY = 1;
export const STALE_ANALYSIS_JOB_MS = 90 * 1000;

export class HierarchicalAnalysisError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number) {
    super(message);
    this.name = "HierarchicalAnalysisError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface DurableJobProgressState {
  jobId: string;
  status:
    | "QUEUED"
    | "PROCESSING"
    | "PAUSING"
    | "PAUSED"
    | "RESUMING"
    | "QUOTA_WAITING"
    | "COMPLETED"
    | "PARTIAL_FAILURE"
    | "FAILED";
  pauseRequested?: boolean;
  totalSegments: number;
  completedSegments: number;
  failedSegments: number;
  queuedSegments?: number;
  processingSegments?: number;
  retryingSegments?: number;
  skippedSegments?: number;
  segmentStates?: Record<string, SegmentExecutionState>;
  quotaWaitUntil: string | null;
  quotaWaitReason: string | null;
  lastProviderStatus: number | null;
  updatedAt: string;
}

export interface AnalyzeDocumentParams {
  documentId: string;
  userId: string;
  forceReanalyze?: boolean;
  providerName?: AIProviderName;
  providerAdapter?: AIProviderAdapter;
  segmentationOptions?: SegmentationOptions;
  concurrency?: number;
  signal?: AbortSignal;
  existingClaimedJobId?: string;
}

export interface HierarchicalAnalysisRunResult {
  documentId: string;
  jobId: string;
  status: "COMPLETED" | "PARTIAL_FAILURE";
  deduplicated: boolean;
  segmentCount: number;
  completedSegments: number;
  failedSegments: number;
  failedSegmentIds?: string[];
  reusedSegments: number;
  firstFailureReason?: string;
  quotaWaitUntil?: string | null;
  totalTokensIn: number;
  totalTokensOut: number;
  totalModelCalls: number;
  totalRetries: number;
  durationMs: number;
  consolidated: ConsolidatedAnalysisResult | null;
}

export interface HierarchicalAnalysisDeps {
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

/**
 * Verifies that a saved segment checkpoint matches the current segment's
 * fingerprint, content hash, and segmentation configuration. Historical
 * checkpoints lacking fingerprint metadata are never assumed safe to reuse.
 */
export function isSegmentCheckpointCompatible(
  savedSeg: SegmentAnalysisRecord,
  seg: AnalysisSegment,
  expectedModelName?: string
): boolean {
  if (savedSeg.status !== "COMPLETED") return false;
  if (savedSeg.segmentId !== seg.segmentId) return false;
  if (expectedModelName && savedSeg.modelName !== expectedModelName) {
    return false;
  }
  if (!savedSeg.fingerprint || savedSeg.fingerprint !== seg.fingerprint) {
    return false;
  }
  if (!savedSeg.contentHash || savedSeg.contentHash !== seg.contentHash) {
    return false;
  }
  if (savedSeg.segmentationVersion !== seg.segmentationVersion) return false;
  if (savedSeg.maxSegmentTokens !== seg.maxSegmentTokens) return false;
  if (savedSeg.overlapTokens !== seg.overlapTokens) return false;
  return true;
}

function extractProvenanceUnits(
  chunks: DocumentChunkRecord[],
  fallbackText: string | null
): ProvenanceUnitInput[] {
  if (chunks.length > 0) {
    return chunks.map((c) => {
      const meta = toRecord(c.metadata);
      return {
        chunkIndex: c.chunkIndex,
        pageNumber: c.pageNumber ?? (typeof meta.pageNumber === "number" ? meta.pageNumber : 1),
        paragraphNumber:
          typeof meta.paragraphNumber === "number" ? meta.paragraphNumber : null,
        sectionHeading:
          typeof meta.sectionHeading === "string" ? meta.sectionHeading : null,
        normalizedText: c.content,
      };
    });
  }

  if (fallbackText && fallbackText.trim().length > 0) {
    return [
      {
        chunkIndex: 0,
        pageNumber: 1,
        paragraphNumber: null,
        sectionHeading: null,
        normalizedText: fallbackText,
      },
    ];
  }

  return [];
}

/**
 * Orchestrates hierarchical legal analysis:
 * 1. Verifies ownership & daily quota.
 * 2. Segments normalized provenance units into token-bounded legal segments.
 * 3. Runs bounded-concurrency section analysis with checkpoint persistence.
 * 4. Reuses already-completed segment checkpoints on partial-failure recovery.
 * 5. Consolidates findings, detects conflicts/missing evidence, and logs usage.
 */
export class HierarchicalAnalysisService {
  constructor(private readonly deps: HierarchicalAnalysisDeps) {}

  async getConsolidatedAnalysis(
    documentId: string,
    userId: string
  ): Promise<ConsolidatedAnalysisResult | null> {
    const doc = await this.deps.documentRepository.findByIdForUser(
      documentId,
      userId
    );
    if (!doc) {
      throw new HierarchicalAnalysisError(
        "Document not found.",
        "DOCUMENT_NOT_FOUND",
        404
      );
    }

    const chunks = await this.deps.chunkRepository.listByDocumentForUser(
      doc.id,
      userId,
      1
    );
    if (chunks.length === 0) return null;
    const meta = toRecord(chunks[0]?.metadata);
    return (meta.phase33Consolidated as ConsolidatedAnalysisResult) ?? null;
  }

  async analyzeDocument(
    params: AnalyzeDocumentParams
  ): Promise<HierarchicalAnalysisRunResult> {
    const startedAt = Date.now();
    const doc = await this.deps.documentRepository.findByIdForUser(
      params.documentId,
      params.userId
    );
    if (!doc) {
      throw new HierarchicalAnalysisError(
        "Document not found.",
        "DOCUMENT_NOT_FOUND",
        404
      );
    }

    if (this.deps.usageService) {
      await this.deps.usageService.assertWithinDailyQuota(params.userId);
    }

    const chunks = this.deps.chunkRepository.listAllByDocumentForUser
      ? await this.deps.chunkRepository.listAllByDocumentForUser(
          doc.id,
          params.userId
        )
      : await this.deps.chunkRepository.listByDocumentForUser(
          doc.id,
          params.userId,
          5000
        );
    const units = extractProvenanceUnits(chunks, doc.extractedText);
    if (units.length === 0) {
      throw new HierarchicalAnalysisError(
        "Document must be extracted and normalized before hierarchical analysis.",
        "EXTRACTION_REQUIRED",
        422
      );
    }

    const chunkByIndex = new Map<number, DocumentChunkRecord>();
    for (const c of chunks) {
      chunkByIndex.set(c.chunkIndex, c);
    }

    const anchorChunk0 = chunks[0];
    const cachedConsolidated = anchorChunk0
      ? (toRecord(anchorChunk0.metadata).phase33Consolidated as
          | ConsolidatedAnalysisResult
          | undefined)
      : undefined;

    let job: SummarizationJobRecord | null =
      await this.deps.jobRepository.findLatestByDocumentForUser(
        doc.id,
        params.userId
      );

    // Idempotent reuse if already analyzed at current version
    if (
      !params.forceReanalyze &&
      cachedConsolidated &&
      cachedConsolidated.analysisVersion === HIERARCHICAL_ANALYSIS_VERSION &&
      job?.status === "COMPLETED"
    ) {
      return {
        documentId: doc.id,
        jobId: job.id,
        status: "COMPLETED",
        deduplicated: true,
        segmentCount: 0,
        completedSegments: 0,
        failedSegments: 0,
        reusedSegments: 0,
        totalTokensIn: 0,
        totalTokensOut: 0,
        totalModelCalls: 0,
        totalRetries: 0,
        durationMs: Date.now() - startedAt,
        consolidated: cachedConsolidated,
      };
    }

    let jobId: string;
    if (params.existingClaimedJobId) {
      jobId = params.existingClaimedJobId;
    } else {
      // Duplicate active job protection & heartbeat-aware stale job recovery
      if (job?.status === "PROCESSING") {
        const lastActivityAt = job.updatedAt ?? job.startedAt;
        const idleMs = lastActivityAt
          ? Date.now() - lastActivityAt.getTime()
          : 0;
        if (idleMs < STALE_ANALYSIS_JOB_MS) {
          throw new HierarchicalAnalysisError(
            "Hierarchical analysis is already in progress for this document.",
            "ANALYSIS_IN_PROGRESS",
            409
          );
        }
      }

      if (!job || job.status === "COMPLETED") {
        job = await this.deps.jobRepository.create({
          userId: params.userId,
          documentId: doc.id,
          aiProvider: params.providerName ?? AI_CONFIG.defaultProvider,
          modelName: getDefaultChatModel(
            params.providerName ?? AI_CONFIG.defaultProvider
          ),
        });
      }

      const staleCutoff = new Date(Date.now() - STALE_ANALYSIS_JOB_MS);
      const activeJob = this.deps.jobRepository.claimProcessingLockForUser
        ? await this.deps.jobRepository.claimProcessingLockForUser({
            id: job.id,
            userId: params.userId,
            staleCutoff,
          })
        : await this.deps.jobRepository.updateStatusForUser({
            id: job.id,
            userId: params.userId,
            status: "PROCESSING",
            errorMessage: null,
            startedAt: new Date(),
            completedAt: null,
          });

      if (!activeJob && this.deps.jobRepository.claimProcessingLockForUser) {
        throw new HierarchicalAnalysisError(
          "Hierarchical analysis is already in progress for this document.",
          "ANALYSIS_IN_PROGRESS",
          409
        );
      }
      jobId = activeJob?.id ?? job.id;
    }

    const segments = segmentProvenanceUnits({
      documentId: doc.id,
      units,
      options: params.segmentationOptions,
    });

    const totalPageCount =
      doc.pageCount ??
      Math.max(...units.map((u) => u.pageNumber), 1);

    const concurrency = Math.max(
      1,
      Math.min(params.concurrency ?? DEFAULT_ANALYSIS_CONCURRENCY, 4)
    );

    const segmentResults: SegmentAnalysisRecord[] = new Array(segments.length);
    let reusedSegments = 0;
    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let totalModelCalls = 0;
    let totalRetries = 0;

    const pendingSegments: AnalysisSegment[] = [];
    for (const seg of segments) {
      const anchor = chunkByIndex.get(seg.anchorChunkIndex);
      const savedSeg = anchor
        ? (toRecord(anchor.metadata).phase33Segment as
            | SegmentAnalysisRecord
            | undefined)
        : undefined;

      const adapterModelName = (
        params.providerAdapter as { modelName?: string } | undefined
      )?.modelName;
      const expectedModelName = params.providerAdapter
        ? adapterModelName
        : getDefaultChatModel(params.providerName ?? AI_CONFIG.defaultProvider);

      if (
        !params.forceReanalyze &&
        savedSeg &&
        isSegmentCheckpointCompatible(savedSeg, seg, expectedModelName)
      ) {
        segmentResults[seg.segmentOrder] = savedSeg;
        reusedSegments += 1;
      } else {
        pendingSegments.push(seg);
      }
    }

    const segmentStates: Record<string, SegmentExecutionState> = {};
    for (const seg of segments) {
      segmentStates[seg.segmentId] = "PENDING";
    }
    for (let idx = 0; idx < segments.length; idx += 1) {
      const seg = segments[idx]!;
      if (segmentResults[seg.segmentOrder]?.status === "COMPLETED") {
        segmentStates[seg.segmentId] = "COMPLETED";
      } else {
        segmentStates[seg.segmentId] = "QUEUED";
      }
    }

    const persistJobProgress = async (state: {
      status: DurableJobProgressState["status"];
      completedCount: number;
      failedCount: number;
      quotaWaitUntil?: string | null;
      quotaWaitReason?: string | null;
      lastProviderStatus?: number | null;
    }) => {
      if (!anchorChunk0) return;
      const stateValues = Object.values(segmentStates);
      const jobState: DurableJobProgressState = {
        jobId,
        status: state.status,
        totalSegments: segments.length,
        completedSegments: state.completedCount,
        failedSegments: state.failedCount,
        queuedSegments: stateValues.filter((s) => s === "QUEUED" || s === "PENDING").length,
        processingSegments: stateValues.filter((s) => s === "PROCESSING").length,
        retryingSegments: stateValues.filter((s) => s === "RETRY_WAITING").length,
        skippedSegments: stateValues.filter((s) => s === "SKIPPED").length,
        segmentStates: { ...segmentStates },
        quotaWaitUntil: state.quotaWaitUntil ?? null,
        quotaWaitReason: state.quotaWaitReason ?? null,
        lastProviderStatus: state.lastProviderStatus ?? null,
        pauseRequested: state.status === "PAUSING" || state.status === "PAUSED",
        updatedAt: new Date().toISOString(),
      };
      try {
        if (this.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
          await this.deps.chunkRepository.mergeChunkMetadataKeyForUser({
            chunkId: anchorChunk0.id,
            userId: params.userId,
            key: "phase33JobState",
            value: jobState,
          });
        } else if (this.deps.chunkRepository.updateChunkMetadataForUser) {
          const latest = await this.deps.chunkRepository.listByDocumentForUser(
            doc.id,
            params.userId,
            1
          );
          const currentMeta = toRecord(
            latest[0]?.metadata ?? anchorChunk0.metadata
          );
          await this.deps.chunkRepository.updateChunkMetadataForUser({
            chunkId: anchorChunk0.id,
            userId: params.userId,
            metadata: {
              ...currentMeta,
              phase33JobState: jobState,
            },
          });
        }
      } catch {
        // Progress persistence must never interrupt analysis
      }
    };

    let pausedByUser = false;
    const isPauseRequested = async (): Promise<boolean> => {
      if (pausedByUser) return true;
      try {
        const latestChunks = await this.deps.chunkRepository.listByDocumentForUser(
          doc.id,
          params.userId,
          1
        );
        const latestAnchor = latestChunks[0];
        if (!latestAnchor) return false;
        const latestMeta = toRecord(latestAnchor.metadata);
        const latestJobState = toRecord(latestMeta.phase33JobState);
        if (
          latestJobState.pauseRequested === true ||
          latestJobState.status === "PAUSING" ||
          latestJobState.status === "PAUSED"
        ) {
          pausedByUser = true;
          return true;
        }
      } catch {
        // Ignore transient read error during pause check
      }
      return false;
    };

    await persistJobProgress({
      status: "PROCESSING",
      completedCount: reusedSegments,
      failedCount: 0,
    });

    let lastProviderStatus: number | null = null;
    let quotaWaitUntil: string | null = null;
    let quotaWaitReason: string | null = null;

    try {
      // Bounded concurrency worker pool
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < pendingSegments.length) {
          if (params.signal?.aborted || (await isPauseRequested())) {
            pausedByUser = true;
            break;
          }

          const seg = pendingSegments[cursor++];
          const segStartedAt = new Date().toISOString();
          segmentStates[seg.segmentId] = "PROCESSING";
          try {
            const rawSegRes = await analyzeLegalSegment({
              segment: seg,
              totalPageCount,
              providerName: params.providerName,
              providerAdapter: params.providerAdapter,
              signal: params.signal,
              userId: params.userId,
              documentId: doc.id,
              processingStage: "hierarchical_analysis",
            });
            const segRes: SegmentAnalysisRecord = {
              ...rawSegRes,
              documentId: doc.id,
              jobId,
              attemptNumber: 1 + rawSegRes.retryCount,
              startedAt: segStartedAt,
              completedAt: new Date().toISOString(),
              lastErrorCode: null,
              lastErrorMessage: null,
              retryable: false,
              checkpointVersion: SEGMENT_CHECKPOINT_VERSION,
            };
            segmentResults[seg.segmentOrder] = segRes;
            segmentStates[seg.segmentId] = "COMPLETED";
            totalTokensIn += segRes.tokensIn;
            totalTokensOut += segRes.tokensOut;
            totalModelCalls += 1 + segRes.retryCount;
            totalRetries += segRes.retryCount;

            if (this.deps.usageService) {
              try {
                await this.deps.usageService.recordUsage({
                  userId: params.userId,
                  provider: segRes.provider,
                  modelName: segRes.modelName,
                  tokensIn: segRes.tokensIn,
                  tokensOut: segRes.tokensOut,
                  cacheHit: false,
                });
              } catch {
                // Usage persistence failure must never trigger duplicate AI requests
              }
            }

            const anchor = chunkByIndex.get(seg.anchorChunkIndex);
            if (anchor) {
              if (this.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
                await this.deps.chunkRepository.mergeChunkMetadataKeyForUser({
                  chunkId: anchor.id,
                  userId: params.userId,
                  key: "phase33Segment",
                  value: segRes,
                });
              } else if (this.deps.chunkRepository.updateChunkMetadataForUser) {
                const latestAnchor =
                  await this.deps.chunkRepository.listByDocumentForUser(
                    doc.id,
                    params.userId,
                    1
                  );
                const existingMeta =
                  anchor.id === anchorChunk0?.id
                    ? toRecord(latestAnchor[0]?.metadata ?? anchor.metadata)
                    : toRecord(anchor.metadata);
                await this.deps.chunkRepository.updateChunkMetadataForUser({
                  chunkId: anchor.id,
                  userId: params.userId,
                  metadata: {
                    ...existingMeta,
                    phase33Segment: segRes,
                  },
                });
              }
            }
            lastProviderStatus = 200;
            quotaWaitUntil = null;
            quotaWaitReason = null;
          } catch (segErr) {
            let errCode: string = "SEGMENT_ANALYSIS_FAILED";
            let errRetryable = false;
            if (segErr instanceof AIProviderError) {
              lastProviderStatus = segErr.statusCode;
              errCode = segErr.code;
              errRetryable = segErr.retryable;
              if (segErr.statusCode === 429) {
                const snap = getGroqRateLimitController().getSnapshot();
                if (snap.cooldownUntilMs > Date.now()) {
                  quotaWaitUntil = new Date(snap.cooldownUntilMs).toISOString();
                  quotaWaitReason = segErr.message.slice(0, 200);
                } else {
                  quotaWaitReason = segErr.message.slice(0, 200);
                }
              }
            }
            const safeErr =
              segErr instanceof Error
                ? segErr.message.slice(0, 300)
                : "Segment analysis failed.";
            const failedRecord: SegmentAnalysisRecord = {
              segmentId: seg.segmentId,
              segmentOrder: seg.segmentOrder,
              anchorChunkIndex: seg.anchorChunkIndex,
              documentId: doc.id,
              jobId,
              status: "FAILED",
              attemptNumber: 1,
              startedAt: segStartedAt,
              completedAt: new Date().toISOString(),
              findings: [],
              unresolvedQuestions: [],
              segmentSummary: "",
              provider: params.providerName ?? AI_CONFIG.defaultProvider,
              modelName: getDefaultChatModel(
                params.providerName ?? AI_CONFIG.defaultProvider
              ),
              tokensIn: 0,
              tokensOut: 0,
              retryCount: 0,
              durationMs: 0,
              errorMessage: safeErr,
              lastErrorCode: errCode,
              lastErrorMessage: safeErr,
              retryable: errRetryable,
              checkpointVersion: SEGMENT_CHECKPOINT_VERSION,
            };
            // Never overwrite an already-COMPLETED segment checkpoint
            if (segmentResults[seg.segmentOrder]?.status !== "COMPLETED") {
              segmentResults[seg.segmentOrder] = failedRecord;
              segmentStates[seg.segmentId] =
                segErr instanceof AIProviderError && segErr.statusCode === 429
                  ? "RETRY_WAITING"
                  : "FAILED";
            }
          } finally {
            const completedSoFar = segmentResults.filter(
              (s) => s && s.status === "COMPLETED"
            ).length;
            const failedSoFar = segmentResults.filter(
              (s) => s && s.status === "FAILED"
            ).length;
            const pausePending = pausedByUser || (await isPauseRequested());
            await persistJobProgress({
              status: pausePending
                ? "PAUSING"
                : quotaWaitUntil
                  ? "QUOTA_WAITING"
                  : "PROCESSING",
              completedCount: completedSoFar,
              failedCount: failedSoFar,
              quotaWaitUntil,
              quotaWaitReason,
              lastProviderStatus,
            });
            // Advance job.updatedAt heartbeat so long active jobs are not treated as stale
            if (!pausePending) {
              try {
                await this.deps.jobRepository.updateStatusForUser({
                  id: jobId,
                  userId: params.userId,
                  status: "PROCESSING",
                });
              } catch {
                // Heartbeat failure must never abort active segment processing
              }
            }
          }
        }
      };

      const workerCount = Math.min(concurrency, Math.max(1, pendingSegments.length));
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      if (pausedByUser || (await isPauseRequested())) {
        const completedSoFar = segmentResults.filter(
          (s) => s && s.status === "COMPLETED"
        ).length;
        const failedSoFar = segmentResults.filter(
          (s) => s && s.status === "FAILED"
        ).length;
        await this.deps.jobRepository.updateStatusForUser({
          id: jobId,
          userId: params.userId,
          status: "QUEUED",
          errorMessage: "PAUSED_BY_USER",
          completedAt: null,
        });
        await persistJobProgress({
          status: "PAUSED",
          completedCount: completedSoFar,
          failedCount: failedSoFar,
          quotaWaitUntil: null,
          quotaWaitReason: "Paused by user.",
          lastProviderStatus,
        });
        return {
          documentId: doc.id,
          jobId,
          status: "PARTIAL_FAILURE",
          deduplicated: false,
          segmentCount: segments.length,
          completedSegments: completedSoFar,
          failedSegments: failedSoFar,
          failedSegmentIds: [],
          reusedSegments,
          firstFailureReason: "Paused by user.",
          quotaWaitUntil: null,
          totalTokensIn,
          totalTokensOut,
          totalModelCalls,
          totalRetries,
          durationMs: Date.now() - startedAt,
          consolidated: null,
        };
      }

      const completedSegments = segmentResults.filter(
        (s) => s && s.status === "COMPLETED"
      );
      const failedSegments = segmentResults.filter(
        (s) => !s || s.status === "FAILED"
      );

      if (failedSegments.length > 0) {
        const firstFailureReason = failedSegments.find((s) => s?.errorMessage)?.errorMessage;
        const summaryMsg = `PARTIAL_FAILURE: ${failedSegments.length} of ${segments.length} segment(s) failed.${firstFailureReason ? ` ${firstFailureReason}` : ""}`;
        await this.deps.jobRepository.updateStatusForUser({
          id: jobId,
          userId: params.userId,
          status: "FAILED",
          errorMessage: summaryMsg.slice(0, 400),
          completedAt: new Date(),
        });

        await persistJobProgress({
          status: quotaWaitUntil ? "QUOTA_WAITING" : "PARTIAL_FAILURE",
          completedCount: completedSegments.length,
          failedCount: failedSegments.length,
          quotaWaitUntil,
          quotaWaitReason,
          lastProviderStatus,
        });

        return {
          documentId: doc.id,
          jobId,
          status: "PARTIAL_FAILURE",
          deduplicated: false,
          segmentCount: segments.length,
          completedSegments: completedSegments.length,
          failedSegments: failedSegments.length,
          failedSegmentIds: failedSegments
            .map((s) => s?.segmentId)
            .filter((id): id is string => Boolean(id)),
          reusedSegments,
          firstFailureReason,
          quotaWaitUntil,
          totalTokensIn,
          totalTokensOut,
          totalModelCalls,
          totalRetries,
          durationMs: Date.now() - startedAt,
          consolidated: null,
        };
      }

      const consolidated = consolidateLegalFindings({
        documentId: doc.id,
        segmentResults: completedSegments,
      });

      if (anchorChunk0) {
        if (this.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
          await this.deps.chunkRepository.mergeChunkMetadataKeyForUser({
            chunkId: anchorChunk0.id,
            userId: params.userId,
            key: "phase33Consolidated",
            value: consolidated,
          });
          await persistJobProgress({
            status: "COMPLETED",
            completedCount: completedSegments.length,
            failedCount: 0,
            lastProviderStatus: 200,
          });
        } else if (this.deps.chunkRepository.updateChunkMetadataForUser) {
          const latestAnchor0 =
            await this.deps.chunkRepository.listByDocumentForUser(
              doc.id,
              params.userId,
              1
            );
          const currentMeta = toRecord(
            latestAnchor0[0]?.metadata ?? anchorChunk0.metadata
          );
          await this.deps.chunkRepository.updateChunkMetadataForUser({
            chunkId: anchorChunk0.id,
            userId: params.userId,
            metadata: {
              ...currentMeta,
              phase33Consolidated: consolidated,
              phase33JobState: {
                jobId,
                status: "COMPLETED",
                totalSegments: segments.length,
                completedSegments: completedSegments.length,
                failedSegments: 0,
                quotaWaitUntil: null,
                quotaWaitReason: null,
                lastProviderStatus: 200,
                updatedAt: new Date().toISOString(),
              } satisfies DurableJobProgressState,
            },
          });
        }
      }

      await this.deps.jobRepository.updateStatusForUser({
        id: jobId,
        userId: params.userId,
        status: "COMPLETED",
        errorMessage: null,
        completedAt: new Date(),
      });

      return {
        documentId: doc.id,
        jobId,
        status: "COMPLETED",
        deduplicated: false,
        segmentCount: segments.length,
        completedSegments: completedSegments.length,
        failedSegments: 0,
        reusedSegments,
        totalTokensIn,
        totalTokensOut,
        totalModelCalls,
        totalRetries,
        durationMs: Date.now() - startedAt,
        consolidated,
      };
    } catch (error) {
      await this.deps.jobRepository.updateStatusForUser({
        id: jobId,
        userId: params.userId,
        status: "FAILED",
        errorMessage:
          error instanceof Error ? error.message.slice(0, 300) : "Analysis failed.",
        completedAt: new Date(),
      });
      throw error;
    }
  }
}
