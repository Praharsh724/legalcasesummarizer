import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DocumentUploadCard } from "@/components/document-upload-card";
import { deriveIndependentWorkflowStatuses } from "@/lib/jobs/durable-qa-runner";

describe("Completed Workspace UX & State Synchronization", () => {
  it("1-4 & 9-10. renders compact completed state with independent Q&A status and hides pipeline & checkpoint-resume messages", () => {
    const qaCases = [
      {
        qaStatus: "PENDING",
        expectedQaText: "Case-Based Q&amp;A: Waiting to start",
        expectedHint:
          "Your legal summary is ready. We are preparing document indexing for Case-Based Q&amp;A. You can use your summary while this process continues.",
      },
      {
        qaStatus: "INDEXING",
        expectedQaText: "Case-Based Q&amp;A: In progress",
        expectedHint:
          "Your legal summary is ready. We are preparing document indexing for Case-Based Q&amp;A. You can use your summary while this process continues.",
      },
      {
        qaStatus: "READY",
        expectedQaText: "Case-Based Q&amp;A: Ready",
        expectedHint: null,
      },
      {
        qaStatus: "FAILED",
        expectedQaText: "Case-Based Q&amp;A: Unable to complete",
        expectedHint:
          "Case-Based Q&amp;A indexing could not complete. Your saved FILAC Legal Summary remains ready to view.",
      },
    ] as const;

    for (const c of qaCases) {
      const html = renderToStaticMarkup(
        React.createElement(DocumentUploadCard, {
          isProcessing: false,
          currentStage: "completed",
          qaStatus: c.qaStatus,
          completedFileName: "Judgment_50_Pages.pdf",
          errorMessage: null,
          duplicateMessage:
            'Resuming "Judgment_50_Pages.pdf" from saved checkpoints...',
          wordCount: 500,
          onWordCountChange: vi.fn(),
          onFileSelected: vi.fn(),
          onViewSummary: vi.fn(),
        })
      );

      expect(html).toContain("Document Status: COMPLETED");
      expect(html).toContain("Legal Case Summary: COMPLETED");
      expect(html).toContain(
        "Your legal judgment has been successfully analyzed. Your FILAC summary is ready to view."
      );
      expect(html).toContain("View Summary");
      expect(html).toContain("Reopen Workspace");
      expect(html).toContain(c.expectedQaText);
      if (c.expectedHint) {
        expect(html).toContain(c.expectedHint);
      }

      // Must NOT render active 6-stage pipeline or stale checkpoint-resume message
      expect(html).not.toContain("Processing Pipeline");
      expect(html).not.toContain("1. Uploading document");
      expect(html).not.toContain("2. Extracting document");
      expect(html).not.toContain("3. Analyzing legal content");
      expect(html).not.toContain("4. Generating FILAC summary");
      expect(html).not.toContain("5. Indexing evidence for Q&amp;A");
      expect(html).not.toContain("from saved checkpoints");
    }
  });

  it("7. prevents stale PROCESSING job/polling state from overwriting COMPLETED FILAC status", () => {
    const derived = deriveIndependentWorkflowStatuses({
      meta: {
        phase34FilacSummaries: [{ status: "COMPLETED" }],
        phase33JobState: { status: "PROCESSING" },
        phase35QaState: { status: "INDEXING" },
      },
      jobStatus: "PROCESSING",
      hasSummary: true,
    });

    expect(derived.filacStatus).toBe("COMPLETED");
    expect(derived.qaStatus).toBe("INDEXING");
  });
});
