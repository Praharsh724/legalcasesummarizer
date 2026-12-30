import type { AIProviderName } from "@/lib/ai/types";

export type ProcessingStage =
  | "hierarchical_analysis"
  | "filac_facts"
  | "filac_issues"
  | "filac_law"
  | "filac_application"
  | "filac_conclusion"
  | "case_qa"
  | "legacy_summarize"
  | "rag_query"
  | "unknown";

export interface AIUsageRateLimitMetadata {
  limitRequests: number | null;
  remainingRequests: number | null;
  resetRequestsMs: number | null;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetTokensMs: number | null;
  retryAfterMs: number | null;
  plannedWaitMs: number | null;
}

export interface AIUsageAttemptRecord {
  requestId: string;
  operationId: string;
  userId: string | null;
  documentId: string | null;
  processingStage: ProcessingStage;
  provider: AIProviderName;
  model: string;
  attemptNumber: number;
  httpStatus: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  tokenSource: "provider" | "missing";
  durationMs: number;
  success: boolean;
  errorCategory: string | null;
  rateLimit?: AIUsageRateLimitMetadata | null;
  timestamp: string;
}

export type AIUsageAttemptSink = (
  record: AIUsageAttemptRecord
) => void | Promise<void>;

const MAX_BUFFER_SIZE = 500;
const attemptBuffer: AIUsageAttemptRecord[] = [];
const customSinks = new Set<AIUsageAttemptSink>();

/**
 * Registers an external telemetry sink (e.g. for metrics or tests).
 * Returns an unsubscribe callback.
 */
export function registerAIUsageSink(sink: AIUsageAttemptSink): () => void {
  customSinks.add(sink);
  return () => {
    customSinks.delete(sink);
  };
}

/**
 * Returns a copy of recent in-memory HTTP attempt records.
 */
export function getRecentAIUsageAttempts(limit = 100): AIUsageAttemptRecord[] {
  const safeLimit = Math.max(1, Math.min(limit, MAX_BUFFER_SIZE));
  return attemptBuffer.slice(-safeLimit);
}

/**
 * Clears the in-memory attempt buffer (intended for isolated unit tests).
 */
export function clearAIUsageAttempts(): void {
  attemptBuffer.length = 0;
}

/**
 * Records a single HTTP attempt safely. Never throws, never logs API keys,
 * prompts, or confidential legal document passages.
 */
export async function recordAIUsageAttempt(
  record: AIUsageAttemptRecord
): Promise<void> {
  attemptBuffer.push(record);
  if (attemptBuffer.length > MAX_BUFFER_SIZE) {
    attemptBuffer.shift();
  }

  // Emit sanitized structured log (strictly metadata, zero prompts/keys)
  try {
    console.info("[AI_USAGE_ATTEMPT]", JSON.stringify(record));
  } catch {
    // Never fail generation due to logging
  }

  for (const sink of customSinks) {
    try {
      await sink(record);
    } catch {
      // Persistence/sink failures must never trigger duplicate AI requests
    }
  }
}
