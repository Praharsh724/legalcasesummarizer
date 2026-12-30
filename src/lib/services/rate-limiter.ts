export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  backend: "upstash-redis" | "unconfigured";
}

export function isUpstashConfigured(): boolean {
  return Boolean(
    process.env.UPSTASH_REDIS_REST_URL &&
      process.env.UPSTASH_REDIS_REST_TOKEN
  );
}

/**
 * Sliding-window / fixed-window rate limiter backed by Upstash Redis REST API.
 * When Upstash credentials are not configured, reports `backend: "unconfigured"`
 * instead of pretending distributed rate limiting is active.
 */
export async function checkRateLimit(params: {
  key: string;
  limit: number;
  windowSeconds: number;
}): Promise<RateLimitResult> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!url || !token) {
    return {
      allowed: true,
      remaining: params.limit,
      backend: "unconfigured",
    };
  }

  const redisKey = `rl:${params.key}`;
  const res = await fetch(`${url.replace(/\/$/, "")}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([
      ["INCR", redisKey],
      ["EXPIRE", redisKey, params.windowSeconds, "NX"],
    ]),
  });

  if (!res.ok) {
    throw new Error(`Upstash Redis rate-limit check failed (${res.status}).`);
  }

  const payload = (await res.json()) as Array<{ result?: number }>;
  const count = Number(payload?.[0]?.result ?? 1);
  return {
    allowed: count <= params.limit,
    remaining: Math.max(0, params.limit - count),
    backend: "upstash-redis",
  };
}
