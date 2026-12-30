import type { AIProviderName } from "@/lib/ai/types";

export type AIErrorCode =
  | "AI_BILLING_REQUIRED"
  | "AI_AUTH_ERROR"
  | "AI_RATE_LIMITED"
  | "AI_PAYLOAD_TOO_LARGE"
  | "AI_CONTEXT_LENGTH_EXCEEDED"
  | "AI_TIMEOUT"
  | "AI_INVALID_RESPONSE"
  | "AI_PROVIDER_ERROR";

export class AIProviderError extends Error {
  public readonly provider: AIProviderName;
  public readonly code: AIErrorCode;
  public readonly statusCode: number;
  public readonly retryable: boolean;

  constructor(params: {
    provider: AIProviderName;
    code: AIErrorCode;
    statusCode: number;
    message: string;
    retryable: boolean;
  }) {
    super(params.message);
    this.name = "AIProviderError";
    this.provider = params.provider;
    this.code = params.code;
    this.statusCode = params.statusCode;
    this.retryable = params.retryable;
  }
}

function extractHttpStatus(error: unknown, msg: string): number | null {
  if (error && typeof error === "object") {
    const record = error as { status?: unknown; statusCode?: unknown };
    if (typeof record.status === "number") return record.status;
    if (typeof record.statusCode === "number") return record.statusCode;
  }

  const httpMatch = msg.match(/\bHTTP\s+(\d{3})\b/i) ?? msg.match(/\[(\d{3})\s+[^\]]+\]/);
  if (httpMatch) {
    const parsed = Number(httpMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 400 && parsed < 600) {
      return parsed;
    }
  }

  return null;
}

/**
 * Normalizes provider SDK / HTTP errors into typed AIProviderError instances.
 * HTTP status codes and structured provider error codes take precedence over
 * message keyword matching so a 429 containing a billing URL is never
 * misclassified as 402 AI_BILLING_REQUIRED.
 */
export function normalizeAIProviderError(
  error: unknown,
  provider: AIProviderName
): AIProviderError {
  if (error instanceof AIProviderError) {
    return error;
  }

  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  const httpStatus = extractHttpStatus(error, msg);

  // 1. Precedence by explicit HTTP status code
  if (httpStatus === 429) {
    return new AIProviderError({
      provider,
      code: "AI_RATE_LIMITED",
      statusCode: 429,
      message: `${provider} API rate limit exceeded. Please retry later.`,
      retryable: true,
    });
  }

  if (httpStatus === 402) {
    return new AIProviderError({
      provider,
      code: "AI_BILLING_REQUIRED",
      statusCode: 402,
      message: `${provider} API billing required: prepayment credits are depleted or billing is inactive.`,
      retryable: false,
    });
  }

  if (httpStatus === 401 || httpStatus === 403) {
    return new AIProviderError({
      provider,
      code: "AI_AUTH_ERROR",
      statusCode: httpStatus === 403 ? 403 : 401,
      message: `${provider} API authentication failed. Verify the server-side API key.`,
      retryable: false,
    });
  }

  if (httpStatus === 413) {
    const isTokenOrContextBudget =
      lower.includes("context length") ||
      lower.includes("maximum context") ||
      lower.includes("token") ||
      lower.includes("tpm") ||
      lower.includes("reduce the length") ||
      lower.includes("request too large");
    return new AIProviderError({
      provider,
      code: isTokenOrContextBudget
        ? "AI_CONTEXT_LENGTH_EXCEEDED"
        : "AI_PAYLOAD_TOO_LARGE",
      statusCode: 413,
      message: isTokenOrContextBudget
        ? `${provider} API request exceeded the model token or context-length budget (HTTP 413). Reduce segment size or request tokens.`
        : `${provider} API request payload too large (HTTP 413). Reduce request size.`,
      retryable: false,
    });
  }

  if (httpStatus === 400 || httpStatus === 404 || httpStatus === 422) {
    return new AIProviderError({
      provider,
      code: "AI_PROVIDER_ERROR",
      statusCode: httpStatus,
      message: `${provider} API rejected the request: ${msg}`,
      retryable: false,
    });
  }

  if (httpStatus !== null && httpStatus >= 500) {
    return new AIProviderError({
      provider,
      code: "AI_PROVIDER_ERROR",
      statusCode: httpStatus,
      message: `${provider} API is temporarily unavailable due to a transient error (HTTP ${httpStatus}). Please retry shortly.`,
      retryable: true,
    });
  }

  // 2. Timeout / abort / network errors
  if (
    (error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError")) ||
    lower.includes("abort") ||
    lower.includes("timeout") ||
    lower.includes("timed out")
  ) {
    return new AIProviderError({
      provider,
      code: "AI_TIMEOUT",
      statusCode: 504,
      message: `${provider} API request timed out.`,
      retryable: true,
    });
  }

  if (
    lower.includes("fetch failed") ||
    lower.includes("econnreset") ||
    lower.includes("etimedout") ||
    lower.includes("enotfound") ||
    lower.includes("socket hang up") ||
    lower.includes("network")
  ) {
    return new AIProviderError({
      provider,
      code: "AI_PROVIDER_ERROR",
      statusCode: 503,
      message: `${provider} API is temporarily unavailable due to a network error. Please retry shortly.`,
      retryable: true,
    });
  }

  // 3. Fallback keyword matching when no HTTP status code is present
  if (
    lower.includes("rate limit") ||
    lower.includes("rate_limit_exceeded") ||
    lower.includes("quota")
  ) {
    return new AIProviderError({
      provider,
      code: "AI_RATE_LIMITED",
      statusCode: 429,
      message: `${provider} API rate limit exceeded. Please retry later.`,
      retryable: true,
    });
  }

  if (
    lower.includes("payment required") ||
    lower.includes("prepayment credits") ||
    lower.includes("billing")
  ) {
    return new AIProviderError({
      provider,
      code: "AI_BILLING_REQUIRED",
      statusCode: 402,
      message: `${provider} API billing required: prepayment credits are depleted or billing is inactive.`,
      retryable: false,
    });
  }

  if (
    lower.includes("api key not valid") ||
    lower.includes("invalid_api_key") ||
    lower.includes("unauthorized") ||
    lower.includes("forbidden")
  ) {
    return new AIProviderError({
      provider,
      code: "AI_AUTH_ERROR",
      statusCode: 401,
      message: `${provider} API authentication failed. Verify the server-side API key.`,
      retryable: false,
    });
  }

  if (
    lower.includes("bad request") ||
    lower.includes("invalid_request_error") ||
    lower.includes("json_validate_failed")
  ) {
    return new AIProviderError({
      provider,
      code: "AI_PROVIDER_ERROR",
      statusCode: 400,
      message: `${provider} API rejected the request: ${msg}`,
      retryable: false,
    });
  }

  if (
    lower.includes("service unavailable") ||
    lower.includes("bad gateway") ||
    lower.includes("gateway timeout") ||
    lower.includes("high demand") ||
    lower.includes("overloaded")
  ) {
    return new AIProviderError({
      provider,
      code: "AI_PROVIDER_ERROR",
      statusCode: 503,
      message: `${provider} API is temporarily unavailable due to high demand. Please retry shortly.`,
      retryable: true,
    });
  }

  return new AIProviderError({
    provider,
    code: "AI_PROVIDER_ERROR",
    statusCode: 502,
    message: `${provider} API request failed: ${msg}`,
    retryable: false,
  });
}
