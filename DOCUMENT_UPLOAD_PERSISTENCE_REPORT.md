# Document Upload Persistence Report

**Date:** 2026-12-30  
**Project:** LegalAssist — Legal Case Summarizer

---

## 1. Upload Lifecycle & Optimistic Reconciliation
1. User selects a PDF in [document-upload-card.tsx](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/components/document-upload-card.tsx); file input resets immediately after validation so subsequent uploads remain available.
2. `processFile()` in [dashboard.tsx](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/components/dashboard.tsx) immediately prepends an optimistic `UploadedDocumentItem` (`id: optimistic-...`, `processingStatus: "UPLOADED"`, `filacStatus: "NOT_STARTED"`, `qaStatus: "PENDING"`).
3. Once `POST /api/documents` returns the canonical server `document` record, the optimistic entry is replaced in-place (deduplicating by `id`) and `isUploading` is released immediately.
4. If `POST /api/documents` fails, the optimistic card stays visible with `processingStatus: "FAILED"`, displays the upload error, and provides a **Remove** action without confusing upload failure with FILAC failure.

---

## 2. Background Refresh & Cache Retention
- `hasLoadedDocsRef` ensures `isLoadingLists` is `true` only on initial load when `uploadedDocuments.length === 0`.
- Subsequent calls to `fetchWorkspaceData()` set `isRefreshingLists(true)` while keeping all rendered cards intact and displaying a subtle `"Refreshing..."` indicator in [document-list.tsx](file:///c:/Users/user/Downloads/legalcase/legalcasesummarizer/src/components/document-list.tsx).
- Refresh errors when documents are already loaded render a non-blocking alert banner above existing cards instead of clearing the list.
