import { describe, expect, it } from "vitest";
import { deriveIndependentWorkflowStatuses } from "@/lib/jobs/durable-qa-runner";
import {
  cleanFilacLegalText,
  computeSmoothedEta,
  formatFilacStatusLabel,
  formatQaStatusLabel,
} from "@/lib/ui/processing-presentation";

describe("FILAC Output Cleanup, Processing UX & Dynamic ETA", () => {
  it("1-3. strips internal provisional/segment prefixes while preserving legal content, citations, and page references", () => {
    const raw =
      "[Provisional — 3/10 segments] The Court held under Section 73 of the Contract Act that damages are recoverable (p.12).";
    const cleaned = cleanFilacLegalText(raw);

    expect(cleaned).not.toContain("Provisional");
    expect(cleaned).not.toContain("3/10 segments");
    expect(cleaned).toContain("Section 73 of the Contract Act");
    expect(cleaned).toContain("(p.12)");

    // Never strips legitimate legal text containing words like "provisional" in context
    const legal = "The Court granted a provisional injunction pending trial (p.4, para.9).";
    expect(cleanFilacLegalText(legal)).toBe(legal);
  });

  it("4-7. maps Q&A statuses accurately without treating pending or retryable states as failed", () => {
    expect(formatQaStatusLabel("PENDING")).toBe("Waiting to start");
    expect(formatQaStatusLabel("QUEUED")).toBe("Waiting to start");
    expect(formatQaStatusLabel("INDEXING")).toBe("In progress");
    expect(formatQaStatusLabel("VALIDATING")).toBe("Almost ready");
    expect(formatQaStatusLabel("RETRY_WAITING")).toBe("Continuing processing");
    expect(formatQaStatusLabel("READY")).toBe("Ready");
    expect(formatQaStatusLabel("FAILED")).toBe("Unable to complete");

    expect(formatFilacStatusLabel("PROCESSING")).toBe("Processing");
    expect(formatFilacStatusLabel("PROVISIONAL")).toBe("Summary available");
    expect(formatFilacStatusLabel("COMPLETED")).toBe("Completed");
  });

  it("8. keeps FILAC accessible while Q&A is still processing", () => {
    const statuses = deriveIndependentWorkflowStatuses({
      meta: {
        phase34FilacSummaries: [{ status: "COMPLETED" }],
        phase35QaState: { status: "INDEXING" },
      },
    });
    expect(statuses.filacStatus).toBe("COMPLETED");
    expect(statuses.qaStatus).toBe("INDEXING");
    expect(formatFilacStatusLabel(statuses.filacStatus)).toBe("Completed");
    expect(formatQaStatusLabel(statuses.qaStatus)).toBe("In progress");
  });

  it("9-11. computes smoothed ETA from measured telemetry, updates as work completes, and handles missing telemetry", () => {
    const missing = computeSmoothedEta({
      totalSegments: 10,
      completedSegments: 0,
      elapsedMs: null,
    });
    expect(missing.label).toBe("Estimating completion time…");
    expect(missing.minMinutes).toBeNull();

    const early = computeSmoothedEta({
      totalSegments: 10,
      completedSegments: 2,
      elapsedMs: 120_000, // 60s/segment -> 8 remaining = ~8 mins
      recentDurationsMs: [60_000, 60_000],
    });
    expect(early.label).toContain("Estimated time remaining:");
    expect(early.minMinutes).toBeGreaterThanOrEqual(1);

    const later = computeSmoothedEta({
      totalSegments: 10,
      completedSegments: 8,
      elapsedMs: 480_000, // 60s/segment -> 2 remaining = ~2 mins
      recentDurationsMs: [60_000, 60_000],
    });
    expect(later.maxMinutes!).toBeLessThan(early.maxMinutes!);
    expect(later.minMinutes!).toBeGreaterThanOrEqual(1);
  });
});
