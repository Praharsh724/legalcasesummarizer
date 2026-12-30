export interface EtaEstimate {
  label: string;
  minMinutes: number | null;
  maxMinutes: number | null;
}

/**
 * Strips internal provisional/segment prefixes (e.g. "[Provisional — 3/10 segments]")
 * from rendered legal text without altering actual legal analysis or citations.
 */
export function cleanFilacLegalText(text: string): string {
  if (!text) return text;
  return text
    .replace(/^\[Provisional\s*[—–-]\s*\d+\/\d+\s+segments\]\s*/i, "")
    .replace(
      /^Provisional:\s*insufficient\s+([a-z]+)\s+findings\s+in\s+the\s+\d+\s+of\s+\d+\s+analyzed\s+segments\s+so\s+far\.$/i,
      "Additional source review is still in progress for this section."
    )
    .trim();
}

/**
 * Maps internal Q&A workflow states to user-friendly labels.
 * Pending or retryable states never display as Failed.
 */
export function formatQaStatusLabel(status?: string | null): string {
  switch (status) {
    case "NOT_STARTED":
    case "PENDING":
    case "QUEUED":
      return "Waiting to start";
    case "INDEXING":
      return "In progress";
    case "VALIDATING":
      return "Almost ready";
    case "RETRY_WAITING":
      return "Continuing processing";
    case "READY":
      return "Ready";
    case "FAILED":
      return "Unable to complete";
    default:
      return "Waiting to start";
  }
}

/**
 * Maps internal FILAC workflow states to user-friendly labels.
 */
export function formatFilacStatusLabel(status?: string | null): string {
  switch (status) {
    case "NOT_STARTED":
    case "PENDING":
      return "Waiting to start";
    case "PROCESSING":
      return "Processing";
    case "FINALIZING":
      return "Finalizing";
    case "PROVISIONAL":
      return "Summary available";
    case "PARTIALLY_FAILED":
      return "Summary available";
    case "COMPLETED":
      return "Completed";
    case "FAILED":
      return "Unable to complete";
    default:
      return "Waiting to start";
  }
}

export interface DocumentCardStatusSummary {
  documentLabel: string;
  documentTone: "success" | "info" | "warning" | "danger" | "neutral";
  filacLabel: string;
  qaLabel: string;
}

/**
 * Computes independent document-card display states.
 * FILAC COMPLETED always yields Document status "Completed" and Legal Summary "Completed",
 * regardless of Q&A status (PENDING, QUEUED, INDEXING, VALIDATING, READY, or FAILED).
 */
export function deriveDocumentCardStatus(params: {
  filacStatus?: string | null;
  qaStatus?: string | null;
  processingStatus?: string | null;
  hasSummary?: boolean;
  isIndexedForQa?: boolean;
  errorMessage?: string | null;
}): DocumentCardStatusSummary {
  const effectiveFilac =
    params.filacStatus ?? (params.hasSummary ? "COMPLETED" : params.processingStatus ?? "NOT_STARTED");
  const effectiveQa =
    params.qaStatus ?? (params.isIndexedForQa ? "READY" : "PENDING");
  const filacLabel = formatFilacStatusLabel(effectiveFilac);
  const qaLabel = params.errorMessage?.startsWith("OCR_REQUIRED")
    ? "Requires OCR"
    : formatQaStatusLabel(effectiveQa);

  if (
    params.errorMessage?.startsWith("OCR_REQUIRED") ||
    params.processingStatus === "OCR_REQUIRED"
  ) {
    return {
      documentLabel: "OCR Required",
      documentTone: "warning",
      filacLabel,
      qaLabel,
    };
  }

  if (effectiveFilac === "COMPLETED" || params.hasSummary) {
    return {
      documentLabel: "Completed",
      documentTone: "success",
      filacLabel: "Completed",
      qaLabel,
    };
  }

  if (params.processingStatus === "PAUSING") {
    return {
      documentLabel: "Pausing...",
      documentTone: "info",
      filacLabel: effectiveFilac === "PROVISIONAL" ? "Summary available" : "Pausing...",
      qaLabel,
    };
  }

  if (params.processingStatus === "PAUSED") {
    return {
      documentLabel: "Paused",
      documentTone: "neutral",
      filacLabel: effectiveFilac === "PROVISIONAL" ? "Summary available" : "Paused",
      qaLabel,
    };
  }

  if (params.processingStatus === "RESUMING") {
    return {
      documentLabel: "Resuming",
      documentTone: "info",
      filacLabel: "Processing",
      qaLabel,
    };
  }

  if (
    effectiveFilac === "PROVISIONAL" ||
    effectiveFilac === "PARTIALLY_FAILED" ||
    params.processingStatus === "PARTIALLY_COMPLETED"
  ) {
    return {
      documentLabel: "Summary available",
      documentTone: "info",
      filacLabel: "Summary available",
      qaLabel,
    };
  }

  if (
    effectiveFilac === "PROCESSING" ||
    effectiveFilac === "FINALIZING" ||
    params.processingStatus === "PROCESSING"
  ) {
    return {
      documentLabel: effectiveFilac === "FINALIZING" ? "Finalizing" : "Processing",
      documentTone: "info",
      filacLabel,
      qaLabel,
    };
  }

  if (effectiveFilac === "FAILED" || params.processingStatus === "FAILED") {
    return {
      documentLabel: "Unable to complete",
      documentTone: "danger",
      filacLabel,
      qaLabel,
    };
  }

  return {
    documentLabel: "Waiting to start",
    documentTone: "neutral",
    filacLabel,
    qaLabel,
  };
}

/**
 * Computes a smoothed, telemetry-driven ETA range from actual completed operations
 * and active quota cooldowns. Returns "Estimating completion time…" when
 * insufficient measurements exist, and never returns 0 while work remains.
 */
export function computeSmoothedEta(params: {
  totalSegments: number;
  completedSegments: number;
  failedSegments?: number;
  elapsedMs?: number | null;
  recentDurationsMs?: number[];
  quotaWaitUntil?: string | null;
  nowMs?: number;
}): EtaEstimate {
  const now = params.nowMs ?? Date.now();
  const failed = params.failedSegments ?? 0;
  const remaining = Math.max(
    0,
    params.totalSegments - params.completedSegments - failed
  );

  if (remaining === 0 && params.totalSegments > 0) {
    return {
      label: "Finalizing summary…",
      minMinutes: 1,
      maxMinutes: 1,
    };
  }

  const hasWallClock =
    params.completedSegments >= 1 &&
    typeof params.elapsedMs === "number" &&
    Number.isFinite(params.elapsedMs) &&
    params.elapsedMs > 0;
  const validRecent = (params.recentDurationsMs ?? []).filter(
    (d) => typeof d === "number" && Number.isFinite(d) && d > 0
  );

  if (!hasWallClock && validRecent.length === 0) {
    return {
      label: "Estimating completion time…",
      minMinutes: null,
      maxMinutes: null,
    };
  }

  const wallAvgMs = hasWallClock
    ? params.elapsedMs! / params.completedSegments
    : null;
  const recentAvgMs =
    validRecent.length > 0
      ? validRecent.reduce((sum, d) => sum + d, 0) / validRecent.length
      : null;

  // Exponential smoothing: weight wall-clock pace (includes quota pacing) with recent segment durations
  const perSegmentMs =
    wallAvgMs !== null && recentAvgMs !== null
      ? wallAvgMs * 0.65 + recentAvgMs * 0.35
      : (wallAvgMs ?? recentAvgMs)!;

  let activeQuotaWaitMs = 0;
  if (params.quotaWaitUntil) {
    const waitMs = Date.parse(params.quotaWaitUntil);
    if (Number.isFinite(waitMs) && waitMs > now) {
      activeQuotaWaitMs = waitMs - now;
    }
  }

  const totalRemainingMs = Math.max(
    60_000,
    remaining * perSegmentMs + activeQuotaWaitMs
  );
  const rawMinutes = totalRemainingMs / 60_000;
  const minMinutes = Math.max(1, Math.floor(rawMinutes * 0.85));
  const maxMinutes = Math.max(minMinutes, Math.ceil(rawMinutes * 1.2));

  if (minMinutes === maxMinutes) {
    return {
      label:
        minMinutes === 1
          ? "Estimated time remaining: about 1 minute"
          : `Estimated time remaining: ~${minMinutes} minutes`,
      minMinutes,
      maxMinutes,
    };
  }

  return {
    label: `Estimated time remaining: ${minMinutes}–${maxMinutes} minutes`,
    minMinutes,
    maxMinutes,
  };
}
