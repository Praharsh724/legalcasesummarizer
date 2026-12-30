# Document Pause & Resume Implementation Report

**Date:** 2026-12-30  
**Project:** LegalAssist — Legal Case Summarizer

---

## 1. Durable PostgreSQL-Backed Pause Architecture
- **Atomic Control Flag (`phase33JobState`):** Pausing sets `pauseRequested: true` and `status: "PAUSING"` (or `"PAUSED"` when no local worker is running) in `document_chunks[0].metadata.phase33JobState` via `cancelDocumentAnalysis()` in [durable-analysis-runner.ts](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/lib/jobs/durable-analysis-runner.ts).
- **Safe Inter-Segment Pause:** `HierarchicalAnalysisService.analyzeDocument()` in [hierarchical-analysis.service.ts](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/lib/services/hierarchical-analysis.service.ts) checks `isPauseRequested()` before starting each segment, allows any in-flight segment to finish cleanly, preserves all `COMPLETED` segment checkpoints and `phase34ProvisionalFilac`, and sets `summarization_jobs` to `status: "QUEUED", errorMessage: "PAUSED_BY_USER", completedAt: null` (never `FAILED`).
- **Startup Recovery Exclusion:** `recoverInterruptedAnalysisJobs()` skips any job where `job.errorMessage === "PAUSED_BY_USER"`, `jobState.pauseRequested === true`, or `jobState.status` is `"PAUSED"` / `"PAUSING"`.
- **User-Initiated Resume:** Clicking **Resume** invokes `POST /api/documents/[id]/analyze` (`{ async: true }`), which clears `pauseRequested`, sets `status: "RESUMING"`, reuses all completed segment checkpoints, and processes only unfinished segments.
