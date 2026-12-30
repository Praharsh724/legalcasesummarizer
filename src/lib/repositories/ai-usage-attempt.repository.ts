import type { PrismaClient } from "@prisma/client";
import type { AIUsageAttemptRecord } from "@/lib/ai/telemetry/groq-usage-tracker";

export interface PersistedAIUsageAttemptRecord {
  id: string;
  requestId: string;
  operationId: string;
  userId: string | null;
  documentId: string | null;
  processingStage: string;
  provider: string;
  modelName: string;
  attemptNumber: number;
  httpStatus: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  tokenSource: string;
  durationMs: number;
  success: boolean;
  errorCategory: string | null;
  createdAt: Date;
}

export interface AIUsageAttemptRepository {
  recordAttempt(record: AIUsageAttemptRecord): Promise<boolean>;
  listByUser(params: {
    userId: string;
    documentId?: string;
    processingStage?: string;
    limit?: number;
  }): Promise<PersistedAIUsageAttemptRecord[]>;
  listByOperationForUser(params: {
    operationId: string;
    userId: string;
  }): Promise<PersistedAIUsageAttemptRecord[]>;
  summarizeForUser(params: {
    userId: string;
    since?: Date;
  }): Promise<{
    totalAttempts: number;
    successfulAttempts: number;
    failedAttempts: number;
    totalTokensIn: number;
    totalTokensOut: number;
  }>;
}

export class PrismaAIUsageAttemptRepository implements AIUsageAttemptRepository {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Idempotently persists a single AI HTTP attempt using `request_id` uniqueness.
   * Returns true if a new row was inserted, false if `request_id` already existed.
   */
  async recordAttempt(record: AIUsageAttemptRecord): Promise<boolean> {
    const createdAt = new Date(record.timestamp);
    const affected = await this.prisma.$executeRaw`
      INSERT INTO public.ai_usage_attempts (
        request_id,
        operation_id,
        user_id,
        document_id,
        processing_stage,
        provider,
        model_name,
        attempt_number,
        http_status,
        tokens_in,
        tokens_out,
        token_source,
        duration_ms,
        success,
        error_category,
        created_at
      ) VALUES (
        ${record.requestId}::uuid,
        ${record.operationId}::uuid,
        ${record.userId}::uuid,
        ${record.documentId}::uuid,
        ${record.processingStage},
        ${record.provider},
        ${record.model},
        ${record.attemptNumber},
        ${record.httpStatus},
        ${record.inputTokens},
        ${record.outputTokens},
        ${record.tokenSource},
        ${record.durationMs},
        ${record.success},
        ${record.errorCategory},
        ${createdAt}
      )
      ON CONFLICT (request_id) DO NOTHING
    `;
    return affected > 0;
  }

  async listByUser(params: {
    userId: string;
    documentId?: string;
    processingStage?: string;
    limit?: number;
  }): Promise<PersistedAIUsageAttemptRecord[]> {
    const take = Math.max(1, Math.min(params.limit ?? 50, 200));

    if (params.documentId && params.processingStage) {
      return this.prisma.$queryRaw<PersistedAIUsageAttemptRecord[]>`
        SELECT
          id::text,
          request_id::text AS "requestId",
          operation_id::text AS "operationId",
          user_id::text AS "userId",
          document_id::text AS "documentId",
          processing_stage AS "processingStage",
          provider,
          model_name AS "modelName",
          attempt_number AS "attemptNumber",
          http_status AS "httpStatus",
          tokens_in AS "tokensIn",
          tokens_out AS "tokensOut",
          token_source AS "tokenSource",
          duration_ms AS "durationMs",
          success,
          error_category AS "errorCategory",
          created_at AS "createdAt"
        FROM public.ai_usage_attempts
        WHERE user_id = ${params.userId}::uuid
          AND document_id = ${params.documentId}::uuid
          AND processing_stage = ${params.processingStage}
        ORDER BY created_at DESC
        LIMIT ${take}
      `;
    }

    if (params.documentId) {
      return this.prisma.$queryRaw<PersistedAIUsageAttemptRecord[]>`
        SELECT
          id::text,
          request_id::text AS "requestId",
          operation_id::text AS "operationId",
          user_id::text AS "userId",
          document_id::text AS "documentId",
          processing_stage AS "processingStage",
          provider,
          model_name AS "modelName",
          attempt_number AS "attemptNumber",
          http_status AS "httpStatus",
          tokens_in AS "tokensIn",
          tokens_out AS "tokensOut",
          token_source AS "tokenSource",
          duration_ms AS "durationMs",
          success,
          error_category AS "errorCategory",
          created_at AS "createdAt"
        FROM public.ai_usage_attempts
        WHERE user_id = ${params.userId}::uuid
          AND document_id = ${params.documentId}::uuid
        ORDER BY created_at DESC
        LIMIT ${take}
      `;
    }

    return this.prisma.$queryRaw<PersistedAIUsageAttemptRecord[]>`
      SELECT
        id::text,
        request_id::text AS "requestId",
        operation_id::text AS "operationId",
        user_id::text AS "userId",
        document_id::text AS "documentId",
        processing_stage AS "processingStage",
        provider,
        model_name AS "modelName",
        attempt_number AS "attemptNumber",
        http_status AS "httpStatus",
        tokens_in AS "tokensIn",
        tokens_out AS "tokensOut",
        token_source AS "tokenSource",
        duration_ms AS "durationMs",
        success,
        error_category AS "errorCategory",
        created_at AS "createdAt"
      FROM public.ai_usage_attempts
      WHERE user_id = ${params.userId}::uuid
      ORDER BY created_at DESC
      LIMIT ${take}
    `;
  }

  async listByOperationForUser(params: {
    operationId: string;
    userId: string;
  }): Promise<PersistedAIUsageAttemptRecord[]> {
    return this.prisma.$queryRaw<PersistedAIUsageAttemptRecord[]>`
      SELECT
        id::text,
        request_id::text AS "requestId",
        operation_id::text AS "operationId",
        user_id::text AS "userId",
        document_id::text AS "documentId",
        processing_stage AS "processingStage",
        provider,
        model_name AS "modelName",
        attempt_number AS "attemptNumber",
        http_status AS "httpStatus",
        tokens_in AS "tokensIn",
        tokens_out AS "tokensOut",
        token_source AS "tokenSource",
        duration_ms AS "durationMs",
        success,
        error_category AS "errorCategory",
        created_at AS "createdAt"
      FROM public.ai_usage_attempts
      WHERE operation_id = ${params.operationId}::uuid
        AND user_id = ${params.userId}::uuid
      ORDER BY attempt_number ASC
    `;
  }

  async summarizeForUser(params: {
    userId: string;
    since?: Date;
  }): Promise<{
    totalAttempts: number;
    successfulAttempts: number;
    failedAttempts: number;
    totalTokensIn: number;
    totalTokensOut: number;
  }> {
    const sinceDate = params.since ?? new Date(0);
    const rows = await this.prisma.$queryRaw<
      Array<{
        total_attempts: number;
        successful_attempts: number;
        failed_attempts: number;
        total_tokens_in: number;
        total_tokens_out: number;
      }>
    >`
      SELECT
        COUNT(*)::int AS total_attempts,
        COUNT(*) FILTER (WHERE success)::int AS successful_attempts,
        COUNT(*) FILTER (WHERE NOT success)::int AS failed_attempts,
        COALESCE(SUM(tokens_in), 0)::int AS total_tokens_in,
        COALESCE(SUM(tokens_out), 0)::int AS total_tokens_out
      FROM public.ai_usage_attempts
      WHERE user_id = ${params.userId}::uuid
        AND created_at >= ${sinceDate}
    `;
    const row = rows[0];
    return {
      totalAttempts: row?.total_attempts ?? 0,
      successfulAttempts: row?.successful_attempts ?? 0,
      failedAttempts: row?.failed_attempts ?? 0,
      totalTokensIn: row?.total_tokens_in ?? 0,
      totalTokensOut: row?.total_tokens_out ?? 0,
    };
  }
}
