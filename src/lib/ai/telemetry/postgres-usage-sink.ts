import {
  registerAIUsageSink,
  type AIUsageAttemptRecord,
} from "@/lib/ai/telemetry/groq-usage-tracker";
import { getPrismaClient } from "@/lib/db/prisma";
import {
  PrismaAIUsageAttemptRepository,
  type AIUsageAttemptRepository,
} from "@/lib/repositories/ai-usage-attempt.repository";

const globalForUsageSink = globalThis as unknown as {
  __durableAIUsageSinkRegistered?: boolean;
  __durableAIUsagePendingWrites?: Set<Promise<void>>;
};

function getPendingWrites(): Set<Promise<void>> {
  if (!globalForUsageSink.__durableAIUsagePendingWrites) {
    globalForUsageSink.__durableAIUsagePendingWrites = new Set();
  }
  return globalForUsageSink.__durableAIUsagePendingWrites;
}

/**
 * Creates a non-fatal PostgreSQL sink handler backed by AIUsageAttemptRepository.
 */
export function createPostgresAIUsageSink(
  repoFactory: () => AIUsageAttemptRepository = () =>
    new PrismaAIUsageAttemptRepository(getPrismaClient())
) {
  return async (record: AIUsageAttemptRecord): Promise<void> => {
    const pending = getPendingWrites();
    const writePromise = (async () => {
      try {
        await repoFactory().recordAttempt(record);
      } catch (err) {
        // Never throw, never log secrets/prompts, never trigger duplicate AI requests
        console.error(
          "[AI_USAGE_PERSIST_ERROR]",
          JSON.stringify({
            requestId: record.requestId,
            operationId: record.operationId,
            message: err instanceof Error ? err.message : "Database write failed",
          })
        );
      }
    })();

    pending.add(writePromise);
    try {
      await writePromise;
    } finally {
      pending.delete(writePromise);
    }
  };
}

/**
 * Registers the durable PostgreSQL sink once per server process when DATABASE_URL is configured.
 */
export function ensureDurableAIUsageSinkRegistered(): void {
  if (typeof window !== "undefined") return;
  if (!process.env.DATABASE_URL?.trim()) return;
  if (globalForUsageSink.__durableAIUsageSinkRegistered) return;

  registerAIUsageSink(createPostgresAIUsageSink());
  globalForUsageSink.__durableAIUsageSinkRegistered = true;
}

/**
 * Waits up to `timeoutMs` for in-flight telemetry writes to settle during shutdown or tests.
 */
export async function flushDurableAIUsageWrites(timeoutMs = 2000): Promise<void> {
  const pending = Array.from(getPendingWrites());
  if (pending.length === 0) return;

  await Promise.race([
    Promise.allSettled(pending).then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

export interface DocumentApiUsageSummary {
  documentId: string;
  groqRequestCount: number;
  successfulRequestCount: number;
  failedRequestCount: number;
  retryCount: number;
  inputTokens: number;
  outputTokens: number;
  provisionalFilacCalls: number;
  finalFilacCalls: number;
  nomicEmbeddingCount: number;
  cachedEmbeddingCount: number;
  qaIndexingCalls: number;
  totalProcessingCostUsd: number | null;
}

export interface TelemetryAttemptRow {
  processingStage: string;
  attemptNumber: number;
  tokensIn: number | null;
  tokensOut: number | null;
  success: boolean;
}

export function aggregateDocumentTelemetry(params: {
  documentId: string;
  attempts: TelemetryAttemptRow[];
  provisionalFilacCalls?: number;
  nomicEmbeddingCount?: number;
  cachedEmbeddingCount?: number;
  qaIndexingCalls?: number;
  inputCostPer1MUsd?: number | null;
  outputCostPer1MUsd?: number | null;
}): DocumentApiUsageSummary {
  let groqRequestCount = 0;
  let successfulRequestCount = 0;
  let failedRequestCount = 0;
  let retryCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let finalFilacCalls = 0;

  for (const row of params.attempts) {
    groqRequestCount += 1;
    if (row.success) successfulRequestCount += 1;
    else failedRequestCount += 1;
    if (row.attemptNumber > 1) retryCount += 1;
    if (typeof row.tokensIn === "number" && Number.isFinite(row.tokensIn)) {
      inputTokens += row.tokensIn;
    }
    if (typeof row.tokensOut === "number" && Number.isFinite(row.tokensOut)) {
      outputTokens += row.tokensOut;
    }
    if (row.processingStage.startsWith("filac_")) {
      finalFilacCalls += 1;
    }
  }

  const inRate =
    params.inputCostPer1MUsd ??
    (process.env.GROQ_INPUT_COST_PER_1M_USD
      ? Number(process.env.GROQ_INPUT_COST_PER_1M_USD)
      : null);
  const outRate =
    params.outputCostPer1MUsd ??
    (process.env.GROQ_OUTPUT_COST_PER_1M_USD
      ? Number(process.env.GROQ_OUTPUT_COST_PER_1M_USD)
      : null);

  const totalProcessingCostUsd =
    typeof inRate === "number" &&
    Number.isFinite(inRate) &&
    inRate >= 0 &&
    typeof outRate === "number" &&
    Number.isFinite(outRate) &&
    outRate >= 0
      ? Number(
          (
            (inputTokens / 1_000_000) * inRate +
            (outputTokens / 1_000_000) * outRate
          ).toFixed(6)
        )
      : null;

  return {
    documentId: params.documentId,
    groqRequestCount,
    successfulRequestCount,
    failedRequestCount,
    retryCount,
    inputTokens,
    outputTokens,
    provisionalFilacCalls: params.provisionalFilacCalls ?? 0,
    finalFilacCalls,
    nomicEmbeddingCount: params.nomicEmbeddingCount ?? 0,
    cachedEmbeddingCount: params.cachedEmbeddingCount ?? 0,
    qaIndexingCalls: params.qaIndexingCalls ?? 0,
    totalProcessingCostUsd,
  };
}
