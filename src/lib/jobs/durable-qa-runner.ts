import type { AIProviderAdapter } from "@/lib/ai/types";
import type {
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
} from "@/lib/repositories/types";
import {
  HybridIndexingError,
  HybridIndexingService,
  type HybridIndexingResult,
} from "@/lib/services/hybrid-indexing.service";
import type { UsageService } from "@/lib/services/usage.service";

export type FilacWorkflowStatus =
  | "NOT_STARTED"
  | "PENDING"
  | "PROCESSING"
  | "FINALIZING"
  | "PROVISIONAL"
  | "COMPLETED"
  | "FAILED"
  | "PARTIALLY_FAILED";

export type QaWorkflowStatus =
  | "NOT_STARTED"
  | "PENDING"
  | "QUEUED"
  | "INDEXING"
  | "VALIDATING"
  | "READY"
  | "RETRY_WAITING"
  | "FAILED";

export interface DurableQaState {
  status: QaWorkflowStatus;
  errorMessage: string | null;
  filacItemsTotal?: number;
  evidenceItemsTotal?: number;
  embeddedCount?: number;
  failedCount?: number;
  updatedAt: string;
}

export interface DurableQaDeps {
  documentRepository: DocumentRepository;
  jobRepository: SummarizationJobRepository;
  chunkRepository: DocumentChunkRepository;
  usageService?: UsageService;
}

export interface EnqueueQaResult {
  accepted: boolean;
  deduplicated: boolean;
  documentId: string;
  qaState: DurableQaState;
}

const globalForQa = globalThis as unknown as {
  __activeDurableQaJobs?: Map<string, Promise<void>>;
};

function getActiveQaJobsMap(): Map<string, Promise<void>> {
  if (!globalForQa.__activeDurableQaJobs) {
    globalForQa.__activeDurableQaJobs = new Map();
  }
  return globalForQa.__activeDurableQaJobs;
}

function toRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

export function deriveIndependentWorkflowStatuses(params: {
  meta: Record<string, unknown>;
  jobStatus?: string | null;
  hasSummary?: boolean;
}): {
  filacStatus: FilacWorkflowStatus;
  qaStatus: QaWorkflowStatus;
} {
  const { meta, jobStatus, hasSummary } = params;
  const filacList = Array.isArray(meta.phase34FilacSummaries)
    ? (meta.phase34FilacSummaries as Array<{ status?: string }>)
    : [];
  const latestFilac = filacList[filacList.length - 1];
  const provisionalFilac = meta.phase34ProvisionalFilac as
    | { status?: string }
    | undefined;
  const jobState = toRecord(meta.phase33JobState);
  const qaState = toRecord(meta.phase35QaState);
  const indexStatus = toRecord(meta.phase35IndexStatus);

  const hasCompletedFilacRecord =
    latestFilac?.status === "COMPLETED" ||
    filacList.some((item) => item?.status === "COMPLETED");

  let filacStatus: FilacWorkflowStatus = "NOT_STARTED";
  if (hasCompletedFilacRecord || hasSummary) {
    filacStatus = "COMPLETED";
  } else if (meta.phase34FilacStatus === "FINALIZING") {
    filacStatus = "FINALIZING";
  } else if (provisionalFilac?.status === "PROVISIONAL") {
    filacStatus = "PROVISIONAL";
  } else if (jobState.status === "PARTIAL_FAILURE") {
    filacStatus = "PARTIALLY_FAILED";
  } else if (jobState.status === "FAILED" || jobStatus === "FAILED") {
    filacStatus = "FAILED";
  } else if (
    jobState.status === "PROCESSING" ||
    jobState.status === "QUOTA_WAITING" ||
    jobStatus === "PROCESSING"
  ) {
    filacStatus = "PROCESSING";
  } else if (jobStatus === "QUEUED" || jobState.status === "QUEUED") {
    filacStatus = "PENDING";
  }

  let qaStatus: QaWorkflowStatus = "PENDING";
  const rawQa = qaState.status;
  if (
    rawQa === "NOT_STARTED" ||
    rawQa === "PENDING" ||
    rawQa === "QUEUED" ||
    rawQa === "INDEXING" ||
    rawQa === "VALIDATING" ||
    rawQa === "READY" ||
    rawQa === "RETRY_WAITING" ||
    rawQa === "FAILED"
  ) {
    qaStatus = rawQa;
  } else if (indexStatus.status === "COMPLETED") {
    qaStatus = "READY";
  } else if (indexStatus.status === "PARTIAL_FAILURE") {
    qaStatus = "FAILED";
  }

  // Strict independence invariant:
  // 1. FILAC COMPLETED always remains COMPLETED regardless of Q&A status.
  // 2. FILAC failure must never falsely mark Q&A READY unless Q&A actually succeeded on valid inputs,
  //    nor automatically change a non-failed Q&A state to FAILED.
  if (
    (filacStatus === "FAILED" || filacStatus === "PARTIALLY_FAILED") &&
    indexStatus.status !== "COMPLETED" &&
    qaStatus !== "READY"
  ) {
    qaStatus = qaStatus === "FAILED" ? "FAILED" : "PENDING";
  }

  return { filacStatus, qaStatus };
}

async function persistQaState(params: {
  chunkRepository: DocumentChunkRepository;
  anchorChunkId: string;
  anchorMeta: Record<string, unknown>;
  userId: string;
  qaState: DurableQaState;
}): Promise<void> {
  if (params.chunkRepository.mergeChunkMetadataKeyForUser) {
    await params.chunkRepository.mergeChunkMetadataKeyForUser({
      chunkId: params.anchorChunkId,
      userId: params.userId,
      key: "phase35QaState",
      value: params.qaState,
    });
  } else if (params.chunkRepository.updateChunkMetadataForUser) {
    await params.chunkRepository.updateChunkMetadataForUser({
      chunkId: params.anchorChunkId,
      userId: params.userId,
      metadata: {
        ...params.anchorMeta,
        phase35QaState: params.qaState,
      },
    });
  }
}

export async function getDocumentQaStatus(params: {
  documentId: string;
  userId: string;
  deps: DurableQaDeps;
}): Promise<{
  filacStatus: FilacWorkflowStatus;
  qaStatus: QaWorkflowStatus;
  qaState: DurableQaState | null;
}> {
  const doc = await params.deps.documentRepository.findByIdForUser(
    params.documentId,
    params.userId
  );
  if (!doc) {
    throw new HybridIndexingError("Document not found.", "DOCUMENT_NOT_FOUND", 404);
  }

  const [job, chunks] = await Promise.all([
    params.deps.jobRepository.findLatestByDocumentForUser(doc.id, params.userId),
    params.deps.chunkRepository.listByDocumentForUser(doc.id, params.userId, 1),
  ]);

  const meta = chunks[0] ? toRecord(chunks[0].metadata) : {};
  const { filacStatus, qaStatus } = deriveIndependentWorkflowStatuses({
    meta,
    jobStatus: job?.status ?? null,
  });
  const qaState = (meta.phase35QaState as DurableQaState | undefined) ?? null;

  return { filacStatus, qaStatus, qaState };
}

export async function enqueueDocumentQaIndexing(params: {
  documentId: string;
  userId: string;
  deps: DurableQaDeps;
  forceReindex?: boolean;
  batchSize?: number;
  providerAdapter?: AIProviderAdapter;
  onComplete?: (result: HybridIndexingResult) => void;
}): Promise<EnqueueQaResult> {
  const doc = await params.deps.documentRepository.findByIdForUser(
    params.documentId,
    params.userId
  );
  if (!doc) {
    throw new HybridIndexingError("Document not found.", "DOCUMENT_NOT_FOUND", 404);
  }

  const chunks = await params.deps.chunkRepository.listByDocumentForUser(
    doc.id,
    params.userId,
    1
  );
  const anchorChunk = chunks[0];
  const meta = anchorChunk ? toRecord(anchorChunk.metadata) : {};
  const { filacStatus, qaStatus } = deriveIndependentWorkflowStatuses({ meta });

  if (!params.forceReindex && qaStatus === "READY") {
    const existingState: DurableQaState = (meta.phase35QaState as
      | DurableQaState
      | undefined) ?? {
      status: "READY",
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    return {
      accepted: false,
      deduplicated: true,
      documentId: doc.id,
      qaState: existingState,
    };
  }

  const activeMap = getActiveQaJobsMap();
  if (activeMap.has(doc.id)) {
    const currentState: DurableQaState = (meta.phase35QaState as
      | DurableQaState
      | undefined) ?? {
      status: "INDEXING",
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    return {
      accepted: true,
      deduplicated: true,
      documentId: doc.id,
      qaState: currentState,
    };
  }

  const queuedState: DurableQaState = {
    status: "QUEUED",
    errorMessage: null,
    updatedAt: new Date().toISOString(),
  };

  if (anchorChunk) {
    await persistQaState({
      chunkRepository: params.deps.chunkRepository,
      anchorChunkId: anchorChunk.id,
      anchorMeta: meta,
      userId: params.userId,
      qaState: queuedState,
    });
  }

  // Resource priority & prerequisite guard:
  // If FILAC is not yet COMPLETED (e.g. PROCESSING, PROVISIONAL, PENDING),
  // keep Q&A QUEUED instead of failing with 422 HIERARCHICAL_ANALYSIS_REQUIRED / FILAC_REQUIRED.
  if (filacStatus !== "COMPLETED") {
    return {
      accepted: true,
      deduplicated: false,
      documentId: doc.id,
      qaState: queuedState,
    };
  }

  const runPromise = (async () => {
    try {
      const service = new HybridIndexingService(params.deps);
      const result = await service.indexDocument({
        documentId: doc.id,
        userId: params.userId,
        forceReindex: params.forceReindex,
        batchSize: params.batchSize,
        providerAdapter: params.providerAdapter,
      });
      params.onComplete?.(result);
    } catch (err) {
      if (anchorChunk) {
        await persistQaState({
          chunkRepository: params.deps.chunkRepository,
          anchorChunkId: anchorChunk.id,
          anchorMeta: meta,
          userId: params.userId,
          qaState: {
            status: "FAILED",
            errorMessage:
              err instanceof Error
                ? err.message.slice(0, 300)
                : "Q&A indexing failed.",
            updatedAt: new Date().toISOString(),
          },
        }).catch(() => {});
      }
    } finally {
      activeMap.delete(doc.id);
    }
  })();

  activeMap.set(doc.id, runPromise);

  return {
    accepted: true,
    deduplicated: false,
    documentId: doc.id,
    qaState: queuedState,
  };
}
