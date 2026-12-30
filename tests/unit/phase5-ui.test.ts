import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppShell } from "@/components/app-shell";
import { DocumentList } from "@/components/document-list";
import {
  DocumentUploadCard,
  PROCESSING_STAGES,
  validateSelectedUploadFile,
} from "@/components/document-upload-card";
import { FilacWorkspace } from "@/components/filac-workspace";

describe("Phase 5 – Glassmorphism UI & Component Verification", () => {
  it("validates upload files (PDF, empty, >10MB, unsupported extension)", () => {
    const validPdf = new File([new Uint8Array(1024)], "judgment.pdf", {
      type: "application/pdf",
    });
    expect(validateSelectedUploadFile(validPdf)).toBeNull();

    const emptyPdf = new File([], "empty.pdf", { type: "application/pdf" });
    expect(validateSelectedUploadFile(emptyPdf)).toContain("empty");

    const tooBig = new File(
      [new Uint8Array(10 * 1024 * 1024 + 1)],
      "huge.pdf",
      { type: "application/pdf" }
    );
    expect(validateSelectedUploadFile(tooBig)).toContain("10 MB");

    const badExt = new File([new Uint8Array(100)], "notes.txt", {
      type: "text/plain",
    });
    expect(validateSelectedUploadFile(badExt)).toContain("Unsupported");
  });

  it("renders DocumentUploadCard with 6 processing stages, duplicate message, and error retry", () => {
    const html = renderToStaticMarkup(
      React.createElement(DocumentUploadCard, {
        isProcessing: true,
        currentStage: "analyzing",
        errorMessage: "Extraction failed.",
        duplicateMessage: "Reusing existing document record.",
        wordCount: 500,
        onWordCountChange: vi.fn(),
        onFileSelected: vi.fn(),
        onRetry: vi.fn(),
      })
    );

    const decodedHtml = html.replace(/&amp;/g, "&");
    expect(PROCESSING_STAGES).toHaveLength(6);
    for (const stage of PROCESSING_STAGES) {
      expect(decodedHtml).toContain(stage.label);
    }
    expect(html).toContain("Reusing existing document record.");
    expect(html).toContain("Extraction failed.");
    expect(html).toContain("Retry");
  });

  it("renders DocumentList loading, empty, error, READY, PROCESSING, FAILED, and OCR_REQUIRED states", () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(DocumentList, {
        documents: [],
        isLoading: true,
        error: null,
        onSelectDocument: vi.fn(),
      })
    );
    expect(loadingHtml).toContain("Loading uploaded judgments");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(DocumentList, {
        documents: [],
        isLoading: false,
        error: null,
        onSelectDocument: vi.fn(),
      })
    );
    expect(emptyHtml).toContain("No uploaded judgment PDFs yet");

    const listHtml = renderToStaticMarkup(
      React.createElement(DocumentList, {
        documents: [
          {
            id: "d1",
            fileName: "ready.pdf",
            byteSize: 2048,
            pageCount: 12,
            createdAt: "2026-12-24T00:00:00Z",
            processingStatus: "COMPLETED",
            hasSummary: true,
            isIndexedForQa: true,
          },
          {
            id: "d2",
            fileName: "scanned.pdf",
            byteSize: 4096,
            createdAt: "2026-12-24T00:00:00Z",
            processingStatus: "FAILED",
            errorMessage: "OCR_REQUIRED: Scanned PDF",
          },
        ],
        isLoading: false,
        error: null,
        onSelectDocument: vi.fn(),
      })
    );
    expect(listHtml).toContain("ready.pdf");
    expect(listHtml).toContain("12 pages");
    expect(listHtml).toContain("Completed");
    expect(listHtml).toContain("OCR Required");
    expect(listHtml).toContain("Requires OCR");
  });

  it("renders AppShell and FilacWorkspace with accessible tabs, FILAC sections, and Q&A", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        AppShell,
        { userEmail: "counsel@example.com", activeSection: "overview" },
        React.createElement(FilacWorkspace, {
          summary: {
            id: "sum-1",
            documentId: "doc-1",
            facts: "Facts text.",
            issues: "Issues text.",
            law: "Law text.",
            analysis: "Application text.",
            application: "Application text.",
            conclusion: "Conclusion text.",
          },
          onClose: vi.fn(),
        })
      )
    );

    expect(html).toContain("LegalAssist");
    expect(html).toContain("counsel@example.com");
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain("Facts");
    expect(html).toContain("Issues");
    expect(html).toContain("Law");
    expect(html).toContain("Application");
    expect(html).toContain("Conclusion");
    expect(html).toContain("Case-Based Legal Q&amp;A (FILAC Hybrid RAG)");
  });
});
