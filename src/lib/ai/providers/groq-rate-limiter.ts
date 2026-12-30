import { AIProviderError } from "@/lib/ai/utils/provider-error";

export interface GroqRateLimitHeaders {
  limitRequests: number | null;
  remainingRequests: number | null;
  resetRequestsMs: number | null;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetTokensMs: number | null;
  limitRequestsDay: number | null;
  remainingRequestsDay: number | null;
  limitTokensDay: number | null;
  remainingTokensDay: number | null;
  retryAfterMs: number | null;
}

export type QuotaAvailabilityTier = "high" | "moderate" | "low" | "exhausted";

export interface GroqRateLimitControllerOptions {
  maxConcurrent?: number;
  maxQueueLength?: number;
  defaultEstimatedTokens?: number;
  safetyMarginTokens?: number;
  maxWaitMs?: number;
  conservativeTpmLimit?: number;
  conservativeRpmLimit?: number;
}

const DEFAULT_MAX_PARSE_DURATION_MS = 3_600_000;
const envMaxWaitMs = Number(process.env.GROQ_MAX_RATE_LIMIT_WAIT_MS);
const DEFAULT_MAX_WAIT_MS =
  Number.isFinite(envMaxWaitMs) && envMaxWaitMs >= 1000
    ? envMaxWaitMs
    : 120_000;
const DEFAULT_ESTIMATED_REQUEST_TOKENS = 4000;
const DEFAULT_TPM_SAFETY_MARGIN = 400;
const DEFAULT_MAX_QUEUE_LENGTH = 50;

const envTpmLimit = Number(process.env.GROQ_TPM_LIMIT);
const DEFAULT_CONSERVATIVE_TPM_LIMIT =
  Number.isFinite(envTpmLimit) && envTpmLimit >= 1000
    ? envTpmLimit
    : process.env.NODE_ENV === "test"
      ? 100_000
      : 8000;

const envRpmLimit = Number(process.env.GROQ_RPM_LIMIT);
const DEFAULT_CONSERVATIVE_RPM_LIMIT =
  Number.isFinite(envRpmLimit) && envRpmLimit >= 1
    ? envRpmLimit
    : process.env.NODE_ENV === "test"
      ? 1000
      : 30;

function parseOptionalInt(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/**
 * Parses Groq / HTTP rate-limit reset durations ("5", "12.5s", "500ms", "1m2.5s", HTTP-date).
 */
export function parseRateLimitDurationMs(
  value: string | null,
  maxMs = DEFAULT_MAX_PARSE_DURATION_MS
): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const numericSeconds = Number(trimmed);
  if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
    return Math.min(Math.ceil(numericSeconds * 1000), maxMs);
  }

  let totalMs = 0;
  let matched = false;
  const durationRegex = /(\d+(?:\.\d+)?)(ms|s|m|h)/gi;
  let match: RegExpExecArray | null;
  while ((match = durationRegex.exec(trimmed)) !== null) {
    matched = true;
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === "ms") totalMs += amount;
    else if (unit === "s") totalMs += amount * 1000;
    else if (unit === "m") totalMs += amount * 60_000;
    else if (unit === "h") totalMs += amount * 3_600_000;
  }
  if (matched) {
    return Math.min(Math.ceil(totalMs), maxMs);
  }

  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, Math.min(dateMs - Date.now(), maxMs));
  }

  return null;
}

export function extractGroqRateLimitHeaders(
  headers: Pick<Headers, "get">
): GroqRateLimitHeaders {
  return {
    limitRequests: parseOptionalInt(headers.get("x-ratelimit-limit-requests")),
    remainingRequests: parseOptionalInt(
      headers.get("x-ratelimit-remaining-requests")
    ),
    resetRequestsMs: parseRateLimitDurationMs(
      headers.get("x-ratelimit-reset-requests")
    ),
    limitTokens: parseOptionalInt(headers.get("x-ratelimit-limit-tokens")),
    remainingTokens: parseOptionalInt(
      headers.get("x-ratelimit-remaining-tokens")
    ),
    resetTokensMs: parseRateLimitDurationMs(
      headers.get("x-ratelimit-reset-tokens")
    ),
    limitRequestsDay: parseOptionalInt(
      headers.get("x-ratelimit-limit-requests-day")
    ),
    remainingRequestsDay: parseOptionalInt(
      headers.get("x-ratelimit-remaining-requests-day")
    ),
    limitTokensDay: parseOptionalInt(
      headers.get("x-ratelimit-limit-tokens-day")
    ),
    remainingTokensDay: parseOptionalInt(
      headers.get("x-ratelimit-remaining-tokens-day")
    ),
    retryAfterMs: parseRateLimitDurationMs(headers.get("retry-after")),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RollingUsageEntry {
  timestampMs: number;
  tokens: number;
}

/**
 * Adaptive, quota-aware Groq rate-limit controller.
 *
 * Tracks RPM, TPM, RPD/TPD headers, in-flight token reservations, and rolling
 * 60-second local token consumption (so missing headers never imply unlimited
 * quota). Paces requests only when quota is moderate/low; high quota processes
 * with zero artificial delay.
 */
export class GroqRateLimitController {
  private readonly maxConcurrent: number;
  private readonly maxQueueLength: number;
  private readonly defaultEstimatedTokens: number;
  private readonly safetyMarginTokens: number;
  public readonly maxWaitMs: number;
  private readonly conservativeTpmLimit: number;
  private readonly conservativeRpmLimit: number;

  private activeCount = 0;
  private inFlightReservedTokens = 0;
  private cooldownUntilMs = 0;
  private waiters: Array<() => void> = [];
  private lastHeaders: GroqRateLimitHeaders | null = null;
  private lastHeadersUpdatedAtMs = 0;
  private rollingUsage: RollingUsageEntry[] = [];

  constructor(options: number | GroqRateLimitControllerOptions = {}) {
    if (typeof options === "number") {
      this.maxConcurrent = Math.max(1, options);
      this.maxQueueLength = DEFAULT_MAX_QUEUE_LENGTH;
      this.defaultEstimatedTokens = DEFAULT_ESTIMATED_REQUEST_TOKENS;
      this.safetyMarginTokens = DEFAULT_TPM_SAFETY_MARGIN;
      this.maxWaitMs = DEFAULT_MAX_WAIT_MS;
      this.conservativeTpmLimit = DEFAULT_CONSERVATIVE_TPM_LIMIT;
      this.conservativeRpmLimit = DEFAULT_CONSERVATIVE_RPM_LIMIT;
    } else {
      this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 1);
      this.maxQueueLength = Math.max(
        1,
        options.maxQueueLength ?? DEFAULT_MAX_QUEUE_LENGTH
      );
      this.defaultEstimatedTokens = Math.max(
        1,
        options.defaultEstimatedTokens ?? DEFAULT_ESTIMATED_REQUEST_TOKENS
      );
      this.safetyMarginTokens = Math.max(
        0,
        options.safetyMarginTokens ?? DEFAULT_TPM_SAFETY_MARGIN
      );
      this.maxWaitMs = Math.max(1000, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
      this.conservativeTpmLimit = Math.max(
        1000,
        options.conservativeTpmLimit ?? DEFAULT_CONSERVATIVE_TPM_LIMIT
      );
      this.conservativeRpmLimit = Math.max(
        1,
        options.conservativeRpmLimit ?? DEFAULT_CONSERVATIVE_RPM_LIMIT
      );
    }
  }

  private pruneRollingUsage(now: number): void {
    const cutoff = now - 60_000;
    while (this.rollingUsage.length > 0 && this.rollingUsage[0].timestampMs < cutoff) {
      this.rollingUsage.shift();
    }
  }

  private getRollingTotals(now: number): { requests: number; tokens: number } {
    this.pruneRollingUsage(now);
    let tokens = 0;
    for (const entry of this.rollingUsage) {
      tokens += entry.tokens;
    }
    return { requests: this.rollingUsage.length, tokens };
  }

  /**
   * Computes current quota availability tier and any required wait before
   * dispatching the next request.
   */
  public evaluateQuotaPacing(estimatedTokens?: number): {
    tier: QuotaAvailabilityTier;
    waitMs: number;
    reason: string | null;
  } {
    const now = Date.now();
    const cooldownWait = this.cooldownUntilMs - now;
    if (cooldownWait > 0) {
      return { tier: "exhausted", waitMs: cooldownWait, reason: "cooldown" };
    }

    const required = Math.max(
      1,
      (estimatedTokens ?? this.defaultEstimatedTokens) + this.safetyMarginTokens
    );

    if (this.lastHeaders) {
      const {
        remainingTokens,
        resetTokensMs,
        limitTokens,
        remainingRequests,
        resetRequestsMs,
        remainingTokensDay,
      } = this.lastHeaders;

      if (remainingTokensDay !== null && remainingTokensDay < required) {
        return {
          tier: "exhausted",
          waitMs: Math.max(resetRequestsMs ?? 60_000, 60_000),
          reason: "TPD exhausted",
        };
      }

      if (remainingRequests !== null && resetRequestsMs !== null && resetRequestsMs > 0) {
        const reqResetAt = this.lastHeadersUpdatedAtMs + resetRequestsMs;
        const reqWindowRemaining = reqResetAt - now;
        if (reqWindowRemaining > 0 && remainingRequests <= 0) {
          return {
            tier: "low",
            waitMs: reqWindowRemaining,
            reason: "RPM reset",
          };
        }
      }

      if (remainingTokens !== null && resetTokensMs !== null && resetTokensMs > 0) {
        const resetAtMs = this.lastHeadersUpdatedAtMs + resetTokensMs;
        const remainingWindowMs = resetAtMs - now;
        if (remainingWindowMs <= 0) {
          this.lastHeaders = { ...this.lastHeaders, remainingTokens: null };
        } else {
          const effectiveRemaining = Math.max(
            0,
            remainingTokens - this.inFlightReservedTokens
          );
          const effectiveRequired =
            limitTokens !== null && required > limitTokens ? limitTokens : required;

          if (effectiveRemaining < effectiveRequired) {
            return {
              tier: "low",
              waitMs: remainingWindowMs,
              reason: "TPM reset",
            };
          }
          if (effectiveRemaining < effectiveRequired * 1.5) {
            // Moderate quota: small proportional pacing (bounded <= 1500ms) to share fairly
            const paceMs = Math.min(1500, Math.floor(remainingWindowMs / 4));
            return { tier: "moderate", waitMs: paceMs, reason: "moderate TPM pacing" };
          }
          return { tier: "high", waitMs: 0, reason: null };
        }
      }
    }

    // Fallback when headers are missing: enforce conservative local rolling 60s RPM/TPM
    const rolling = this.getRollingTotals(now);
    const projectedTokens =
      rolling.tokens + this.inFlightReservedTokens + required;
    const effectiveTpm = Math.max(this.conservativeTpmLimit, required);

    if (rolling.requests + this.activeCount >= this.conservativeRpmLimit && this.rollingUsage.length > 0) {
      const oldestMs = this.rollingUsage[0].timestampMs + 60_000 - now;
      return {
        tier: "low",
        waitMs: Math.max(250, oldestMs),
        reason: "local conservative RPM window",
      };
    }

    if (projectedTokens > effectiveTpm && this.rollingUsage.length > 0) {
      const oldestMs = this.rollingUsage[0].timestampMs + 60_000 - now;
      return {
        tier: "low",
        waitMs: Math.max(250, oldestMs),
        reason: "local conservative TPM window",
      };
    }

    return { tier: "high", waitMs: 0, reason: null };
  }

  private assertWithinMaxWait(waitMs: number, reason: string): void {
    if (waitMs > this.maxWaitMs) {
      throw new AIProviderError({
        provider: "groq",
        code: "AI_RATE_LIMITED",
        statusCode: 429,
        message: `Groq rate-limit ${reason} (${Math.ceil(waitMs / 1000)}s) exceeds maximum permitted wait (${Math.ceil(this.maxWaitMs / 1000)}s). Completed segments are checkpointed for later recovery.`,
        retryable: false,
      });
    }
  }

  async acquire(
    estimatedTokens?: number
  ): Promise<(actualTokensUsed?: number | null) => void> {
    const reserveTokens = Math.max(
      0,
      estimatedTokens ?? this.defaultEstimatedTokens
    );

    while (true) {
      const pacing = this.evaluateQuotaPacing(estimatedTokens);
      if (pacing.waitMs > 0 && (pacing.tier === "exhausted" || this.activeCount < this.maxConcurrent)) {
        this.assertWithinMaxWait(pacing.waitMs, pacing.reason ?? "cooldown");
        await sleep(pacing.waitMs);
        continue;
      }

      if (this.activeCount < this.maxConcurrent) {
        this.activeCount += 1;
        this.inFlightReservedTokens += reserveTokens;
        let released = false;
        return (actualTokensUsed?: number | null) => {
          if (released) return;
          released = true;
          this.activeCount = Math.max(0, this.activeCount - 1);
          this.inFlightReservedTokens = Math.max(
            0,
            this.inFlightReservedTokens - reserveTokens
          );
          const recordedTokens =
            typeof actualTokensUsed === "number" && actualTokensUsed >= 0
              ? actualTokensUsed
              : reserveTokens;
          this.rollingUsage.push({
            timestampMs: Date.now(),
            tokens: recordedTokens,
          });
          const next = this.waiters.shift();
          if (next) next();
        };
      }

      if (this.waiters.length >= this.maxQueueLength) {
        throw new AIProviderError({
          provider: "groq",
          code: "AI_RATE_LIMITED",
          statusCode: 429,
          message: "Groq rate-limiter queue is full. Please retry shortly.",
          retryable: true,
        });
      }

      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
    }
  }

  recordResponse(
    headers: Pick<Headers, "get">,
    status: number
  ): GroqRateLimitHeaders & { plannedWaitMs: number | null } {
    const parsed = extractGroqRateLimitHeaders(headers);
    const now = Date.now();
    this.lastHeaders = parsed;
    this.lastHeadersUpdatedAtMs = now;
    let plannedWaitMs: number | null = null;

    if (status === 429) {
      const resetWindow = Math.max(
        parsed.resetTokensMs ?? 0,
        parsed.resetRequestsMs ?? 0
      );
      const delay =
        parsed.retryAfterMs !== null
          ? Math.max(parsed.retryAfterMs, resetWindow)
          : resetWindow > 0
            ? resetWindow
            : 1500;
      plannedWaitMs = delay;
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, now + delay);
      return { ...parsed, plannedWaitMs };
    }

    if (
      parsed.remainingRequests === 0 &&
      parsed.resetRequestsMs !== null &&
      parsed.resetRequestsMs > 0
    ) {
      plannedWaitMs = parsed.resetRequestsMs;
      this.cooldownUntilMs = Math.max(
        this.cooldownUntilMs,
        now + parsed.resetRequestsMs
      );
    }

    return { ...parsed, plannedWaitMs };
  }

  getSnapshot() {
    const rolling = this.getRollingTotals(Date.now());
    return {
      activeCount: this.activeCount,
      inFlightReservedTokens: this.inFlightReservedTokens,
      queuedCount: this.waiters.length,
      cooldownRemainingMs: Math.max(0, this.cooldownUntilMs - Date.now()),
      cooldownUntilMs: this.cooldownUntilMs,
      rollingRequests60s: rolling.requests,
      rollingTokens60s: rolling.tokens,
      lastHeaders: this.lastHeaders,
    };
  }

  restoreCooldownUntil(timestampMs: number): void {
    if (Number.isFinite(timestampMs) && timestampMs > Date.now()) {
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, timestampMs);
    }
  }

  reset(): void {
    this.activeCount = 0;
    this.inFlightReservedTokens = 0;
    this.cooldownUntilMs = 0;
    this.lastHeaders = null;
    this.lastHeadersUpdatedAtMs = 0;
    this.rollingUsage = [];
    while (this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

const globalForRateLimiter = globalThis as unknown as {
  __groqRateLimitController?: GroqRateLimitController;
};

export function getGroqRateLimitController(): GroqRateLimitController {
  if (!globalForRateLimiter.__groqRateLimitController) {
    globalForRateLimiter.__groqRateLimitController =
      new GroqRateLimitController({ maxConcurrent: 1 });
  }
  return globalForRateLimiter.__groqRateLimitController;
}
