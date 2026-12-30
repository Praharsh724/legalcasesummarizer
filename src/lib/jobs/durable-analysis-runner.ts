import { AI_CONFIG, getDefaultChatModel } from "@/lib/ai/config/ai-config";
import { getGroqRateLimitController } from "@/lib/ai/providers/groq-rate-limiter";
import type { ConsolidatedAnalysisResult } from "@/lib/ai/schemas/hierarchical-analysis.schema";
import { flushDurableAIUsageWrites } from "@/lib/ai/telemetry/postgres-usage-sink";
import type { AIProviderAdapter, AIProviderName } from "@/lib/ai/types";
import type {
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRecord,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import {
  HIERARCHICAL_ANALYSIS_VERSION,
  HierarchicalAnalysisError,
  HierarchicalAnalysisService,
  STALE_ANALYSIS_JOB_MS,
  type DurableJobProgressState,
} from "@/lib/services/hierarchical-analysis.service";
import type { UsageService } from "@/lib/services/usage.service";

export interface DurableAnalysisDeps {
  documentRepository: DocumentRepository;
  jobRepository: SummarizationJobRepository;
  chunkRepository: DocumentChunkRepository;
  usageService?: UsageService;
}

export interface EnqueueAnalysisResult {
  accepted: boolean;
  deduplicated: boolean;
  documentId: string;
  jobId: string;
  status: DurableJobProgressState["status"];
  progress: DurableJobProgressState | null;
  consolidated?: ConsolidatedAnalysisResult | null;
}

const MAX_AUTO_RESUME_WAIT_MS = 15 * 60 * 1000;

const globalForRunner = globalThis as unknown as {
  __activeDurableAnalysisJobs?: Map<string, Promise<void>>;
  __activeWorkerAborts?: Map<string, AbortController>;
  __scheduledQuotaTimers?: Map<string, ReturnType<typeof setTimeout>>;
};

function getActiveJobsMap(): Map<string, Promise<void>> {
  if (!globalForRunner.__activeDurableAnalysisJobs) {
    globalForRunner.__activeDurableAnalysisJobs = new Map();
  }
  return globalForRunner.__activeDurableAnalysisJobs;
}

function getAbortMap(): Map<string, AbortController> {
  if (!globalForRunner.__activeWorkerAborts) {
    globalForRunner.__activeWorkerAborts = new Map();
  }
  return globalForRunner.__activeWorkerAborts;
}

function getTimersMap(): Map<string, ReturnType<typeof setTimeout>> {
  if (!globalForRunner.__scheduledQuotaTimers) {
    globalForRunner.__scheduledQuotaTimers = new Map();
  }
  return globalForRunner.__scheduledQuotaTimers;
}

function clearScheduledResumeTimer(documentId: string): void {
  const timers = getTimersMap();
  const existing = timers.get(documentId);
  if (existing) {
    clearTimeout(existing);
    timers.delete(documentId);
  }
}

function toRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export async function getDocumentAnalysisStatus(params: {
  documentId: string;
  userId: string;
  deps: DurableAnalysisDeps;
}): Promise<{
  consolidated: ConsolidatedAnalysisResult | null;
  job: SummarizationJobRecord | null;
  progress: DurableJobProgressState | null;
}> {
  const doc = await params.deps.documentRepository.findByIdForUser(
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

  const [job, chunks] = await Promise.all([
    params.deps.jobRepository.findLatestByDocumentForUser(
      doc.id,
      params.userId
    ),
    params.deps.chunkRepository.listByDocumentForUser(doc.id, params.userId, 1),
  ]);

  const meta = chunks[0] ? toRecord(chunks[0].metadata) : {};
  const consolidated =
    (meta.phase33Consolidated as ConsolidatedAnalysisResult | undefined) ?? null;
  const rawProgress =
    (meta.phase33JobState as DurableJobProgressState | undefined) ?? null;

  const elapsedMs =
    job?.startedAt && rawProgress
      ? Math.max(0, Date.now() - new Date(job.startedAt).getTime())
      : null;

  const progress = rawProgress
    ? {
        ...rawProgress,
        ...(elapsedMs !== null ? { elapsedMs } : {}),
      }
    : null;

  return { consolidated, job, progress };
}

export async function enqueueDocumentAnalysis(params: {
  documentId: string;
  userId: string;
  forceReanalyze?: boolean;
  providerName?: AIProviderName;
  providerAdapter?: AIProviderAdapter;
  deps: DurableAnalysisDeps;
}): Promise<EnqueueAnalysisResult> {
  const doc = await params.deps.documentRepository.findByIdForUser(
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

  const anchorChunks = await params.deps.chunkRepository.listByDocumentForUser(
    doc.id,
    params.userId,
    1
  );
  const anchor0 = anchorChunks[0];
  const meta0 = anchor0 ? toRecord(anchor0.metadata) : {};
  const cachedConsolidated =
    (meta0.phase33Consolidated as ConsolidatedAnalysisResult | undefined) ?? null;
  const existingProgress =
    (meta0.phase33JobState as DurableJobProgressState | undefined) ?? null;

  const existingJob = await params.deps.jobRepository.findLatestByDocumentForUser(
    doc.id,
    params.userId
  );

  if (
    !params.forceReanalyze &&
    cachedConsolidated &&
    cachedConsolidated.analysisVersion === HIERARCHICAL_ANALYSIS_VERSION &&
    existingJob?.status === "COMPLETED"
  ) {
    return {
      accepted: false,
      deduplicated: true,
      documentId: doc.id,
      jobId: existingJob.id,
      status: "COMPLETED",
      progress: existingProgress,
      consolidated: cachedConsolidated,
    };
  }

  const activeMap = getActiveJobsMap();
  if (activeMap.has(doc.id)) {
    throw new HierarchicalAnalysisError(
      "Hierarchical analysis is already in progress for this document.",
      "ANALYSIS_IN_PROGRESS",
      409
    );
  }

  const providerName = params.providerName ?? AI_CONFIG.defaultProvider;
  const modelName = getDefaultChatModel(providerName);
  const staleCutoff = new Date(Date.now() - STALE_ANALYSIS_JOB_MS);

  let jobId: string;
  if (params.deps.jobRepository.claimOrCreateProcessingJobForUser) {
    const claimResult =
      await params.deps.jobRepository.claimOrCreateProcessingJobForUser({
        documentId: doc.id,
        userId: params.userId,
        aiProvider: providerName,
        modelName,
        staleCutoff,
      });
    if (!claimResult.claimed) {
      throw new HierarchicalAnalysisError(
        "Hierarchical analysis is already in progress for this document.",
        "ANALYSIS_IN_PROGRESS",
        409
      );
    }
    jobId = claimResult.job.id;
  } else {
    let job = existingJob;
    if (job?.status === "PROCESSING") {
      const lastActivityAt = job.updatedAt ?? job.startedAt;
      const idleMs = lastActivityAt ? Date.now() - lastActivityAt.getTime() : 0;
      if (idleMs < STALE_ANALYSIS_JOB_MS) {
        throw new HierarchicalAnalysisError(
          "Hierarchical analysis is already in progress for this document.",
          "ANALYSIS_IN_PROGRESS",
          409
        );
      }
    }
    if (!job || job.status === "COMPLETED") {
      job = await params.deps.jobRepository.create({
        userId: params.userId,
        documentId: doc.id,
        aiProvider: providerName,
        modelName,
      });
    }
    const claimed = params.deps.jobRepository.claimProcessingLockForUser
      ? await params.deps.jobRepository.claimProcessingLockForUser({
          id: job.id,
          userId: params.userId,
          staleCutoff,
        })
      : await params.deps.jobRepository.updateStatusForUser({
          id: job.id,
          userId: params.userId,
          status: "PROCESSING",
          errorMessage: null,
          startedAt: new Date(),
          completedAt: null,
        });
    if (!claimed && params.deps.jobRepository.claimProcessingLockForUser) {
      throw new HierarchicalAnalysisError(
        "Hierarchical analysis is already in progress for this document.",
        "ANALYSIS_IN_PROGRESS",
        409
      );
    }
    jobId = claimed?.id ?? job.id;
  }

  clearScheduledResumeTimer(doc.id);

  // Clear any prior PAUSED / PAUSING state so worker can resume cleanly
  const resumeChunks = await params.deps.chunkRepository.listByDocumentForUser(
    doc.id,
    params.userId,
    1
  );
  const resumeAnchor = resumeChunks[0];
  if (resumeAnchor) {
    const resumeMeta = toRecord(resumeAnchor.metadata);
    const prevJobState = toRecord(resumeMeta.phase33JobState);
    if (
      prevJobState.pauseRequested === true ||
      prevJobState.status === "PAUSED" ||
      prevJobState.status === "PAUSING"
    ) {
      const nextJobState = {
        ...prevJobState,
        status: "RESUMING",
        pauseRequested: false,
        quotaWaitReason: null,
        updatedAt: new Date().toISOString(),
      };
      if (params.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
        await params.deps.chunkRepository.mergeChunkMetadataKeyForUser({
          chunkId: resumeAnchor.id,
          userId: params.userId,
          key: "phase33JobState",
          value: nextJobState,
        });
      } else if (params.deps.chunkRepository.updateChunkMetadataForUser) {
        await params.deps.chunkRepository.updateChunkMetadataForUser({
          chunkId: resumeAnchor.id,
          userId: params.userId,
          metadata: {
            ...resumeMeta,
            phase33JobState: nextJobState,
          },
        });
      }
    }
  }

  // Restore any persisted quota cooldown before launching worker
  if (existingProgress?.quotaWaitUntil) {
    const waitUntilMs = Date.parse(existingProgress.quotaWaitUntil);
    if (Number.isFinite(waitUntilMs) && waitUntilMs > Date.now()) {
      getGroqRateLimitController().restoreCooldownUntil(waitUntilMs);
    }
  }

  const workerAbort = new AbortController();
  getAbortMap().set(doc.id, workerAbort);

  const service = new HierarchicalAnalysisService(params.deps);
  const runnerPromise = new Promise<void>((resolve) => {
    setImmediate(async () => {
      try {
        const res = await service.analyzeDocument({
          documentId: doc.id,
          userId: params.userId,
          forceReanalyze: params.forceReanalyze,
          providerName,
          providerAdapter: params.providerAdapter,
          signal: workerAbort.signal,
          existingClaimedJobId: jobId,
        });

        // Release worker capacity and schedule auto-resume if paused for a bounded quota reset
        if (res.status === "PARTIAL_FAILURE" && res.quotaWaitUntil) {
          const waitUntilMs = Date.parse(res.quotaWaitUntil);
          const delayMs = waitUntilMs - Date.now();
          if (Number.isFinite(delayMs) && delayMs > 0 && delayMs <= MAX_AUTO_RESUME_WAIT_MS) {
            await params.deps.jobRepository.updateStatusForUser({
              id: jobId,
              userId: params.userId,
              status: "QUEUED",
              errorMessage: null,
              completedAt: null,
            });
            const timer = setTimeout(() => {
              getTimersMap().delete(doc.id);
              void enqueueDocumentAnalysis({
                documentId: doc.id,
                userId: params.userId,
                providerName,
                providerAdapter: params.providerAdapter,
                deps: params.deps,
              }).catch(() => undefined);
            }, delayMs + 250);
            if (typeof timer.unref === "function") timer.unref();
            getTimersMap().set(doc.id, timer);
          }
        }
      } catch (err) {
        try {
          await params.deps.jobRepository.updateStatusForUser({
            id: jobId,
            userId: params.userId,
            status: "FAILED",
            errorMessage:
              err instanceof Error
                ? err.message.slice(0, 400)
                : "Background analysis failed.",
            completedAt: new Date(),
          });
        } catch {
          // Ignore status update error on background failure
        }
      } finally {
        activeMap.delete(doc.id);
        getAbortMap().delete(doc.id);
        resolve();
      }
    });
  });

  activeMap.set(doc.id, runnerPromise);

  return {
    accepted: true,
    deduplicated: false,
    documentId: doc.id,
    jobId,
    status: "PROCESSING",
    progress: existingProgress,
  };
}

/**
 * Recovers interrupted PROCESSING/QUEUED jobs with expired leases on worker startup.
 * Never restarts COMPLETED or terminal FAILED jobs, and respects persisted quotaWaitUntil.
 */
export async function recoverInterruptedAnalysisJobs(params: {
  findInterruptedJobs: (staleCutoff: Date) => Promise<SummarizationJobRecord[]>;
  deps: DurableAnalysisDeps;
  providerAdapter?: AIProviderAdapter;
}): Promise<{ recoveredJobIds: string[]; deferredQuotaJobIds: string[] }> {
  const staleCutoff = new Date(Date.now() - STALE_ANALYSIS_JOB_MS);
  const interrupted = await params.findInterruptedJobs(staleCutoff);
  const recoveredJobIds: string[] = [];
  const deferredQuotaJobIds: string[] = [];

  for (const job of interrupted) {
    if (!job.documentId) continue;
    if (job.status !== "PROCESSING" && job.status !== "QUEUED") continue;
    if (job.errorMessage === "PAUSED_BY_USER") continue;

    const chunks = await params.deps.chunkRepository.listByDocumentForUser(
      job.documentId,
      job.userId,
      1
    );
    const meta0 = chunks[0] ? toRecord(chunks[0].metadata) : {};
    const jobState = meta0.phase33JobState as
      | (DurableJobProgressState & { pauseRequested?: boolean })
      | undefined;

    if (
      jobState?.pauseRequested === true ||
      jobState?.status === "PAUSED" ||
      jobState?.status === "PAUSING"
    ) {
      continue;
    }

    if (jobState?.quotaWaitUntil) {
      const waitUntilMs = Date.parse(jobState.quotaWaitUntil);
      const delayMs = waitUntilMs - Date.now();
      if (Number.isFinite(delayMs) && delayMs > 0) {
        getGroqRateLimitController().restoreCooldownUntil(waitUntilMs);
        deferredQuotaJobIds.push(job.id);
        if (delayMs <= MAX_AUTO_RESUME_WAIT_MS && !getTimersMap().has(job.documentId)) {
          const docId = job.documentId;
          const uid = job.userId;
          const timer = setTimeout(() => {
            getTimersMap().delete(docId);
            void enqueueDocumentAnalysis({
              documentId: docId,
              userId: uid,
              providerAdapter: params.providerAdapter,
              deps: params.deps,
            }).catch(() => undefined);
          }, delayMs + 250);
          if (typeof timer.unref === "function") timer.unref();
          getTimersMap().set(docId, timer);
        }
        continue;
      }
    }

    try {
      await enqueueDocumentAnalysis({
        documentId: job.documentId,
        userId: job.userId,
        providerAdapter: params.providerAdapter,
        deps: params.deps,
      });
      recoveredJobIds.push(job.id);
    } catch {
      // Another worker already claimed or document is ineligible
    }
  }

  return { recoveredJobIds, deferredQuotaJobIds };
}

/**
 * Gracefully stops active background workers and flushes pending telemetry on shutdown.
 */
export async function shutdownDurableAnalysisWorkers(
  timeoutMs = 2000
): Promise<void> {
  for (const timer of getTimersMap().values()) {
    clearTimeout(timer);
  }
  getTimersMap().clear();

  for (const controller of getAbortMap().values()) {
    controller.abort();
  }

  const active = Array.from(getActiveJobsMap().values());
  if (active.length > 0) {
    await Promise.race([
      Promise.allSettled(active).then(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  await flushDurableAIUsageWrites(timeoutMs);
}

/**
 * Stops an active or queued document analysis job for the owning user while
 * preserving all already-completed segment checkpoints.
 */
export async function cancelDocumentAnalysis(params: {
  documentId: string;
  userId: string;
  deps: DurableAnalysisDeps;
}): Promise<{
  stopped: boolean;
  documentId: string;
  jobId: string | null;
  status: string;
}> {
  const doc = await params.deps.documentRepository.findByIdForUser(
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

  clearScheduledResumeTimer(doc.id);
  const hasLocalActiveWorker = getActiveJobsMap().has(doc.id);

  const chunks = await params.deps.chunkRepository.listByDocumentForUser(
    doc.id,
    params.userId,
    1
  );
  const anchor0 = chunks[0];
  const nextControlStatus = hasLocalActiveWorker ? "PAUSING" : "PAUSED";
  if (anchor0) {
    const meta0 = toRecord(anchor0.metadata);
    const prevState = toRecord(meta0.phase33JobState);
    const nextState = {
      ...prevState,
      status: nextControlStatus,
      pauseRequested: true,
      quotaWaitUntil: null,
      quotaWaitReason: "Paused by user.",
      updatedAt: new Date().toISOString(),
    };
    if (params.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
      await params.deps.chunkRepository.mergeChunkMetadataKeyForUser({
        chunkId: anchor0.id,
        userId: params.userId,
        key: "phase33JobState",
        value: nextState,
      });
    } else if (params.deps.chunkRepository.updateChunkMetadataForUser) {
      await params.deps.chunkRepository.updateChunkMetadataForUser({
        chunkId: anchor0.id,
        userId: params.userId,
        metadata: {
          ...meta0,
          phase33JobState: nextState,
        },
      });
    }
  }

  const latestJob = await params.deps.jobRepository.findLatestByDocumentForUser(
    doc.id,
    params.userId
  );
  if (
    latestJob &&
    (latestJob.status === "PROCESSING" || latestJob.status === "QUEUED") &&
    !hasLocalActiveWorker
  ) {
    await params.deps.jobRepository.updateStatusForUser({
      id: latestJob.id,
      userId: params.userId,
      status: "QUEUED",
      errorMessage: "PAUSED_BY_USER",
      completedAt: null,
    });
  }

  return {
    stopped: true,
    documentId: doc.id,
    jobId: latestJob?.id ?? null,
    status: nextControlStatus,
  };
}
