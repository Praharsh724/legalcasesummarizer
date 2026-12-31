import { createRequire } from "module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as wakeGet, OPTIONS as wakeOptions } from "@/app/api/wake/route";

const require = createRequire(import.meta.url);
const wakeMod = require("../../recruiter-landing/app.js") as {
  STATES: Record<string, string>;
  RETRY_DELAYS_MS: number[];
  MAX_WAIT_MS: number;
  isValidReadyPayload: (p: unknown) => boolean;
  getBackoffDelayMs: (idx: number) => number;
  createWakeController: (opts: Record<string, unknown>) => {
    start: () => void;
    retry: () => void;
    destroy: () => void;
    getState: () => string;
  };
};

describe("Phase 2 & 4 — /api/wake & Recruiter Landing Wake-Up State Machine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("1-2. /api/wake GET returns 200 ready JSON with no-store & CORS, and OPTIONS returns 204", async () => {
    const res = await wakeGet();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const body = (await res.json()) as {
      status: string;
      service: string;
      timestamp: string;
    };
    expect(body.status).toBe("ready");
    expect(body.service).toBe("LegalAssist");
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);

    const optRes = await wakeOptions();
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("Access-Control-Allow-Methods")).toContain("GET");
  });

  it("3. detects READY immediately when backend is awake and avoids concurrent loops", async () => {
    const states: string[] = [];
    const redirects: string[] = [];
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: "ready", service: "LegalAssist" }),
    }));

    const ctrl = wakeMod.createWakeController({
      fetchImpl,
      redirectDelayMs: 500,
      onStateChange: (s: { state: string }) => states.push(s.state),
      onRedirect: (u: string) => redirects.push(u),
    });

    ctrl.start();
    ctrl.start(); // Should not launch a second concurrent loop
    await vi.advanceTimersByTimeAsync(10);
    expect(ctrl.getState()).toBe("READY");
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(600);
    expect(redirects).toEqual(["https://legalcasesummarizer.onrender.com"]);
    expect(states).toContain("CHECKING");
    expect(states).toContain("READY");
    ctrl.destroy();
  });

  it("4-7. retries on 502, 503, invalid JSON, and AbortError timeout until READY", async () => {
    let call = 0;
    const fetchImpl = vi.fn(async () => {
      call += 1;
      if (call === 1) return { ok: false, status: 502 };
      if (call === 2) return { ok: false, status: 503 };
      if (call === 3) {
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError("Unexpected token <");
          },
        };
      }
      if (call === 4) {
        const err = new Error("Timed out");
        err.name = "AbortError";
        throw err;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "ready" }),
      };
    });

    const redirects: string[] = [];
    const ctrl = wakeMod.createWakeController({
      fetchImpl,
      redirectDelayMs: 100,
      onRedirect: (u: string) => redirects.push(u),
    });

    ctrl.start();
    await vi.advanceTimersByTimeAsync(3000 + 5000 + 8000 + 12000 + 500);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(ctrl.getState()).toBe("READY");
    expect(redirects).toEqual(["https://legalcasesummarizer.onrender.com"]);
    ctrl.destroy();
  });

  it("8-9. transitions to FAILED after 120s maxWaitMs and supports manual retry()", async () => {
    let now = 0;
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 502 }));
    const ctrl = wakeMod.createWakeController({
      fetchImpl,
      maxWaitMs: 120000,
      nowFn: () => now,
    });

    ctrl.start();
    for (let i = 0; i < 15; i += 1) {
      now += 10000;
      await vi.advanceTimersByTimeAsync(10000);
    }
    expect(ctrl.getState()).toBe("FAILED");

    // Manual retry resets clock and retries
    fetchImpl.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: "ready" }),
    } as never);
    ctrl.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(ctrl.getState()).toBe("READY");
    ctrl.destroy();
  });
});
