# Document Status Consistency Report

**Date:** 2026-12-30  
**Project:** LegalAssist — Legal Case Summarizer

---

## 1. Canonical Status Mapping
Single source of truth implemented across [documents-handler.ts](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/lib/api/documents-handler.ts), [durable-qa-runner.ts](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/lib/jobs/durable-qa-runner.ts), [processing-presentation.ts](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/lib/ui/processing-presentation.ts), and [document-list.tsx](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/components/document-list.tsx):

- **FILAC Status:** `NOT_STARTED`, `PROCESSING`, `FINALIZING`, `PROVISIONAL`, `COMPLETED`, `FAILED`, `PARTIALLY_FAILED`
- **Q&A Status:** `NOT_STARTED`, `PENDING`, `QUEUED`, `INDEXING`, `VALIDATING`, `READY`, `RETRY_WAITING`, `FAILED`
- **Document Processing Status:** `UPLOADED`, `QUEUED`, `PROCESSING`, `PAUSING`, `PAUSED`, `RESUMING`, `COMPLETED`, `PARTIALLY_COMPLETED`, `FAILED`

---

## 2. Enforced Invariants
1. `FILAC COMPLETED` always yields Document status `Completed` and Legal Summary `Completed`, regardless of Q&A state.
2. `PAUSED` and `PAUSING` never render `Failed` or red error badges.
3. Completed documents display **View Summary** and never display **Resume**.
4. Stale `PROCESSING` polling responses never overwrite locally confirmed `COMPLETED` states (`completedDocIdsRef`).
