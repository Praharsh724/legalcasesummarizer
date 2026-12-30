import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  getGroqRateLimitController,
  GroqRateLimitController,
} from "@/lib/ai/providers/groq-rate-limiter";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import { clearAIUsageAttempts } from "@/lib/ai/telemetry/groq-usage-tracker";

describe("Phase 6.16.3 — Adaptive Groq Quota Scheduling", () => {
  beforeEach(() => {
    delete process.env.DATABASE_URL;
    process.env.GROQ_API_KEY = "test-groq-key";
    clearAIUsageAttempts();
    getGroqRateLimitController().reset();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("evaluates high, moderate, low, and TPD-exhausted quota tiers without arbitrary delays on high quota", async () => {
    const ctrl = new GroqRateLimitController({
      maxConcurrent: 2,
      safetyMarginTokens: 400,
    });

    // High quota -> 0ms delay
    ctrl.recordResponse(
      new Headers({
        "x-ratelimit-limit-tokens": "20000",
        "x-ratelimit-remaining-tokens": "15000",
        "x-ratelimit-reset-tokens": "4s",
        "x-ratelimit-remaining-requests": "20",
        "x-ratelimit-reset-requests": "4s",
      }),
      200
    );
    expect(ctrl.evaluateQuotaPacing(3000)).toEqual({
      tier: "high",
      waitMs: 0,
      reason: null,
    });

    // Moderate quota (3400 <= 4500 < 5100) -> proportional pace <= 1500ms
    ctrl.recordResponse(
      new Headers({
        "x-ratelimit-limit-tokens": "20000",
        "x-ratelimit-remaining-tokens": "4500",
        "x-ratelimit-reset-tokens": "4s",
      }),
      200
    );
    const mod = ctrl.evaluateQuotaPacing(3000);
    expect(mod.tier).toBe("moderate");
    expect(mod.waitMs).toBeGreaterThan(0);
    expect(mod.waitMs).toBeLessThanOrEqual(1500);

    // TPD exhausted -> exhausted tier
    ctrl.recordResponse(
      new Headers({
        "x-ratelimit-limit-tokens-day": "100000",
        "x-ratelimit-remaining-tokens-day": "500",
        "x-ratelimit-reset-requests": "120s",
      }),
      200
    );
    const tpd = ctrl.evaluateQuotaPacing(3000);
    expect(tpd.tier).toBe("exhausted");
    expect(tpd.reason).toBe("TPD exhausted");
  });

  it("enforces conservative local rolling 60s TPM/RPM when headers are missing and tracks in-flight reservations", async () => {
    const ctrl = new GroqRateLimitController({
      maxConcurrent: 2,
      conservativeTpmLimit: 8000,
      conservativeRpmLimit: 30,
      safetyMarginTokens: 400,
    });

    const rel1 = await ctrl.acquire(3500);
    expect(ctrl.getSnapshot().inFlightReservedTokens).toBe(3500);

    // Second concurrent acquire sees 3500 in-flight + 3500 + 400 = 7400 <= 8000
    const rel2 = await ctrl.acquire(3500);
    expect(ctrl.getSnapshot().inFlightReservedTokens).toBe(7000);

    // Release with actual tokens (3200 + 3100 = 6300 in rolling 60s window)
    rel1(3200);
    rel2(3100);
    expect(ctrl.getSnapshot().inFlightReservedTokens).toBe(0);
    expect(ctrl.getSnapshot().rollingTokens60s).toBe(6300);
    expect(ctrl.getSnapshot().rollingRequests60s).toBe(2);

    // Next request of 3500 (+400 margin = 3900) exceeds remaining 8000 - 6300 = 1700
    const pacing = ctrl.evaluateQuotaPacing(3500);
    expect(pacing.tier).toBe("low");
    expect(pacing.reason).toBe("local conservative TPM window");
    expect(pacing.waitMs).toBeGreaterThan(0);
  });

  it("records actual prompt+completion tokens from OpenAICompatibleProvider into rolling 60s quota", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ ok: true }) } }],
          usage: { prompt_tokens: 1100, completion_tokens: 900 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const provider = new OpenAICompatibleProvider("groq");
    await provider.generateStructured({
      systemPrompt: "Sys",
      userPrompt: "User",
      schema: z.object({ ok: z.boolean() }),
      options: { maxOutputTokens: 4096 },
    });

    const snap = getGroqRateLimitController().getSnapshot();
    expect(snap.rollingTokens60s).toBe(2000);
    expect(snap.rollingRequests60s).toBe(1);
  });
});
