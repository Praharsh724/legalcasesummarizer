import type { UsageEventRepository } from "@/lib/repositories/types";

export interface QuotaLimits {
  maxDailyRequests: number;
  maxDailyTokens: number;
}

export const DEFAULT_QUOTA_LIMITS: QuotaLimits = {
  maxDailyRequests: 50,
  maxDailyTokens: 500_000,
};

export class QuotaExceededError extends Error {
  public readonly code = "QUOTA_EXCEEDED";
  public readonly statusCode = 429;

  constructor(message: string) {
    super(message);
    this.name = "QuotaExceededError";
  }
}

/**
 * Estimates USD cost by provider and model for internal usage metering.
 * Groq text generation and Gemini embeddings use separate rate schedules.
 */
export function estimateRequestCostUsd(params: {
  provider?: string;
  modelName: string;
  tokensIn: number;
  tokensOut: number;
}): number {
  const model = params.modelName.toLowerCase();
  const provider = params.provider?.toLowerCase();

  if (model.includes("embedding")) {
    return 0.0;
  }

  // Provider-specific per-1M-token metering estimates
  if (provider === "groq" || model.includes("gpt-oss") || model.includes("llama")) {
    const inRatePer1M = 0.15;
    const outRatePer1M = 0.6;
    return (
      (params.tokensIn / 1_000_000) * inRatePer1M +
      (params.tokensOut / 1_000_000) * outRatePer1M
    );
  }

  // Default / Gemini fallback rates
  const inRatePer1M = 0.15;
  const outRatePer1M = 0.6;
  return (
    (params.tokensIn / 1_000_000) * inRatePer1M +
    (params.tokensOut / 1_000_000) * outRatePer1M
  );
}

export class UsageService {
  constructor(
    private readonly usageRepo: UsageEventRepository,
    private readonly limits: QuotaLimits = DEFAULT_QUOTA_LIMITS
  ) {}

  async assertWithinDailyQuota(userId: string): Promise<void> {
    const startOfDay = new Date();
    startOfDay.setUTCHours(0, 0, 0, 0);

    const totals = await this.usageRepo.getTotalsForUserSince(userId, startOfDay);

    if (totals.totalRequests >= this.limits.maxDailyRequests) {
      throw new QuotaExceededError(
        `Daily request limit (${this.limits.maxDailyRequests}) exceeded.`
      );
    }

    if (totals.totalTokensIn + totals.totalTokensOut >= this.limits.maxDailyTokens) {
      throw new QuotaExceededError(
        `Daily token quota (${this.limits.maxDailyTokens}) exceeded.`
      );
    }
  }

  async recordUsage(params: {
    userId: string;
    provider: string;
    modelName: string;
    tokensIn: number;
    tokensOut: number;
    cacheHit?: boolean;
  }) {
    return this.usageRepo.create(params);
  }
}
