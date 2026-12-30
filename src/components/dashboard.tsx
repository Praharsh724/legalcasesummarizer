'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FileText, Search } from "lucide-react";
import { summarizeDocument } from "@/app/actions/summarize";
import { AppShell, type WorkspaceNavSection } from "@/components/app-shell";
import {
  DocumentList,
  type UploadedDocumentItem,
} from "@/components/document-list";
import {
  DocumentUploadCard,
  type AnalysisProgressView,
  type ProcessingStageKey,
} from "@/components/document-upload-card";
import {
  FilacWorkspace,
  type ActiveSummaryView,
} from "@/components/filac-workspace";
import { GlassCard, GlassStatusBadge } from "@/components/ui/glass";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/contexts/auth-context";
import { useToast } from "@/hooks/use-toast";
import { cleanFilacLegalText } from "@/lib/ui/processing-presentation";

async function safeReadJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(
      `Server returned HTTP ${res.status}: ${text.slice(0, 140) || res.statusText}`
    );
  }
}

export function Dashboard() {
  const [activeSummary, setActiveSummary] = useState<ActiveSummaryView | null>(null);
  const [activeSection, setActiveSection] = useState<WorkspaceNavSection>("overview");
  const [isProcessing, setIsProcessing] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const isProcessingRef = useRef(false);
  const isUploadingRef = useRef(false);
  isProcessingRef.current = isProcessing;
  isUploadingRef.current = isUploading;
  const pollingDocIdsRef = useRef<Set<string>>(new Set());
  const completedDocIdsRef = useRef<Set<string>>(new Set());
  const hasLoadedDocsRef = useRef(false);
  const [currentStage, setCurrentStage] = useState<ProcessingStageKey | null>(null);
  const [analysisProgress, setAnalysisProgress] =
    useState<AnalysisProgressView | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [duplicateMessage, setDuplicateMessage] = useState<string | null>(null);
  const [lastSelectedFile, setLastSelectedFile] = useState<File | null>(null);

  const [savedSummaries, setSavedSummaries] = useState<ActiveSummaryView[]>([]);
  const [uploadedDocuments, setUploadedDocuments] = useState<UploadedDocumentItem[]>([]);
  const [isLoadingLists, setIsLoadingLists] = useState(false);
  const [isRefreshingLists, setIsRefreshingLists] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [wordCount, setWordCount] = useState<number | undefined>(undefined);
  const [qaStatus, setQaStatus] = useState<string | null>(null);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);

  const { toast } = useToast();
  const { user, loading, logout } = useAuth();
  const router = useRouter();

  const pollAnalysisUntilComplete = useCallback(
    async (docId: string): Promise<"COMPLETED" | "FAILED"> => {
      if (pollingDocIdsRef.current.has(docId)) {
        return "COMPLETED";
      }
      pollingDocIdsRef.current.add(docId);
      try {
        for (let tick = 0; tick < 600; tick += 1) {
          const res = await fetch(`/api/documents/${docId}/analyze`, {
            method: "GET",
            credentials: "include",
          });
          if (!res.ok) {
            throw new Error("Could not fetch background analysis status.");
          }
          const data = (await res.json()) as {
            consolidated?: unknown | null;
            job?: { status?: string; errorMessage?: string | null } | null;
            progress?: AnalysisProgressView | null;
          };
          if (completedDocIdsRef.current.has(docId)) {
            return "COMPLETED";
          }
          if (data.progress) {
            setAnalysisProgress(data.progress);
          }
          if (data.consolidated) {
            return "COMPLETED";
          }
          if (
            data.job?.status === "FAILED" &&
            data.progress?.status !== "PROCESSING" &&
            data.progress?.status !== "QUOTA_WAITING"
          ) {
            return "FAILED";
          }
          await new Promise((r) => setTimeout(r, 3000));
        }
        throw new Error(
          "Analysis is still running in the background. Refresh shortly to check status."
        );
      } finally {
        pollingDocIdsRef.current.delete(docId);
      }
    },
    []
  );

  const fetchWorkspaceData = useCallback(async () => {
    if (!user) {
      hasLoadedDocsRef.current = false;
      setSavedSummaries([]);
      setUploadedDocuments([]);
      setListError(null);
      return;
    }

    if (!hasLoadedDocsRef.current) {
      setIsLoadingLists(true);
    } else {
      setIsRefreshingLists(true);
    }
    setListError(null);

    try {
      const [sumRes, docRes] = await Promise.all([
        fetch("/api/summaries?limit=20", {
          method: "GET",
          credentials: "include",
        }),
        fetch("/api/documents?limit=20", {
          method: "GET",
          credentials: "include",
        }),
      ]);

      if (!sumRes.ok) {
        throw new Error("Could not retrieve saved summaries.");
      }

      const sumData = (await sumRes.json()) as { items?: ActiveSummaryView[] };
      setSavedSummaries(sumData.items ?? []);

      if (docRes.ok) {
        const docData = (await docRes.json()) as { items?: UploadedDocumentItem[] };
        const serverItems = docData.items ?? [];
        hasLoadedDocsRef.current = true;

        // Restore active background jobs after page refresh (up to 2 active jobs),
        // never treating already-completed or paused FILAC documents as active processing.
        const reconciledServerItems = serverItems.map((item) => {
          if (item.filacStatus === "COMPLETED") {
            completedDocIdsRef.current.add(item.id);
          } else if (completedDocIdsRef.current.has(item.id)) {
            return {
              ...item,
              filacStatus: "COMPLETED",
              processingStatus: "COMPLETED",
              hasSummary: true,
            };
          }
          return item;
        });

        setUploadedDocuments((prev) => {
          const optimisticActive = prev.filter((d) =>
            d.id.startsWith("optimistic-")
          );
          const merged = [...optimisticActive];
          const seen = new Set(merged.map((d) => d.id));
          for (const item of reconciledServerItems) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return merged;
        });

        const activeDocs = reconciledServerItems
          .filter(
            (d) =>
              d.filacStatus !== "COMPLETED" &&
              (d.processingStatus === "PROCESSING" ||
                d.processingStatus === "RESUMING" ||
                d.processingStatus === "QUEUED")
          )
          .slice(0, 2);
        if (activeDocs.length > 0 && !isProcessingRef.current) {
          setCurrentStage("analyzing");
          for (const activeDoc of activeDocs) {
            if (!pollingDocIdsRef.current.has(activeDoc.id)) {
              void pollAnalysisUntilComplete(activeDoc.id)
                .then(() => {
                  setCurrentStage(null);
                  return fetchWorkspaceData();
                })
                .catch((err) => {
                  setUploadError(
                    err instanceof Error ? err.message : "Background job failed."
                  );
                  setCurrentStage(null);
                });
            }
          }
        }
      }
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : "Could not retrieve workspace data from the database.";
      setListError(message);
      toast({
        title: "Error Loading Workspace",
        description: message,
        variant: "destructive",
      });
    } finally {
      setIsLoadingLists(false);
      setIsRefreshingLists(false);
    }
  }, [user, toast, pollAnalysisUntilComplete]);

  useEffect(() => {
    fetchWorkspaceData();
  }, [fetchWorkspaceData]);

  const filteredSummaries = useMemo(() => {
    if (!searchQuery.trim()) return savedSummaries;
    const term = searchQuery.toLowerCase();
    return savedSummaries.filter((s) => {
      const appText = s.application ?? s.analysis ?? "";
      return (
        (s.facts || "").toLowerCase().includes(term) ||
        (s.issues || "").toLowerCase().includes(term) ||
        (s.law || "").toLowerCase().includes(term) ||
        appText.toLowerCase().includes(term) ||
        (s.conclusion || "").toLowerCase().includes(term)
      );
    });
  }, [searchQuery, savedSummaries]);

  const handleStopProcessing = async (targetDocId: string) => {
    setUploadedDocuments((prev) =>
      prev.map((d) =>
        d.id === targetDocId ? { ...d, processingStatus: "PAUSING" } : d
      )
    );
    try {
      const res = await fetch(`/api/documents/${targetDocId}/analyze`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error ?? "Could not pause processing.");
      }
      const data = (await res.json().catch(() => ({}))) as { status?: string };
      const nextStatus = data.status === "PAUSING" ? "PAUSING" : "PAUSED";
      pollingDocIdsRef.current.delete(targetDocId);
      setUploadedDocuments((prev) =>
        prev.map((d) =>
          d.id === targetDocId ? { ...d, processingStatus: nextStatus } : d
        )
      );
      setIsProcessing(false);
      setCurrentStage(null);
      toast({
        title: "Processing Paused",
        description:
          "Active analysis was paused safely. Completed segment checkpoints remain saved, and you can upload another judgment or resume later.",
      });
      await fetchWorkspaceData();
    } catch (err) {
      toast({
        title: "Pause Failed",
        description:
          err instanceof Error ? err.message : "Could not pause processing.",
        variant: "destructive",
      });
      await fetchWorkspaceData();
    }
  };

  const handleLogout = async () => {
    await logout();
    router.push("/login");
    router.refresh();
  };

  const runAnalyzeFilacAndIndex = async (
    docId: string
  ): Promise<"COMPLETED" | "IN_PROGRESS"> => {
    setCurrentStage("analyzing");
    const analyzeRes = await fetch(`/api/documents/${docId}/analyze`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ async: true }),
    });
    const analyzeData = await safeReadJson<{
      accepted?: boolean;
      deduplicated?: boolean;
      status?: string;
      code?: string;
      progress?: AnalysisProgressView | null;
      firstFailureReason?: string;
      completedSegments?: number;
      segmentCount?: number;
      error?: string;
    }>(analyzeRes);

    if (analyzeData.progress) {
      setAnalysisProgress(analyzeData.progress);
    }

    let analysisFailed = false;
    let analysisFailureMessage: string | null = null;

    if (
      analyzeRes.status === 202 ||
      analyzeRes.status === 409 ||
      analyzeData.code === "ANALYSIS_IN_PROGRESS"
    ) {
      setUploadError(null);
      if (analyzeRes.status === 409) {
        setDuplicateMessage(
          "Hierarchical analysis is currently running in the background. Tracking progress..."
        );
      }
      const pollResult = await pollAnalysisUntilComplete(docId);
      if (pollResult === "FAILED") {
        analysisFailed = true;
        analysisFailureMessage =
          "Hierarchical analysis partially failed. Generating provisional FILAC from completed segments...";
      }
    } else if (!analyzeRes.ok || analyzeData.status === "PARTIAL_FAILURE") {
      analysisFailed = true;
      analysisFailureMessage =
        analyzeData.firstFailureReason ??
        analyzeData.error ??
        `Hierarchical analysis incomplete (${analyzeData.completedSegments ?? 0}/${analyzeData.segmentCount ?? "?"} segments).`;
    }

    setCurrentStage("filac");
    const filacRes = await fetch(`/api/documents/${docId}/filac`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(analysisFailed ? { provisional: true } : {}),
    });
    const filacData = await safeReadJson<{
      provisional?: boolean;
      available?: boolean;
      code?: string;
      payload?: {
        summaryId: string;
        facts: { summaryText: string };
        issues: { summaryText: string };
        law: { summaryText: string };
        application: { summaryText: string };
        conclusion: { summaryText: string };
      } | null;
      error?: string;
    }>(filacRes);

    // If final FILAC returned 422 HIERARCHICAL_ANALYSIS_REQUIRED, try provisional fallback
    let resolvedPayload = filacData.payload ?? null;
    let isProvisionalResult = Boolean(filacData.provisional);
    if ((!filacRes.ok || !resolvedPayload) && !analysisFailed) {
      const provRes = await fetch(`/api/documents/${docId}/filac`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provisional: true }),
      });
      const provData = await safeReadJson<{
        payload?: typeof resolvedPayload;
      }>(provRes);
      if (provRes.ok && provData.payload) {
        resolvedPayload = provData.payload;
        isProvisionalResult = true;
      }
    }

    if (!resolvedPayload) {
      throw new Error(
        analysisFailureMessage ??
          filacData.error ??
          "FILAC generation failed: no completed segments available yet."
      );
    }

    // FILAC-First: immediately publish the validated (or provisional) FILAC summary
    // so the user can view & use it while Case-Based Q&A indexing runs in the background.
    const p = resolvedPayload;
    setActiveSummary({
      id: p.summaryId,
      documentId: docId,
      facts: cleanFilacLegalText(p.facts.summaryText),
      issues: cleanFilacLegalText(p.issues.summaryText),
      law: cleanFilacLegalText(p.law.summaryText),
      analysis: cleanFilacLegalText(p.application.summaryText),
      application: cleanFilacLegalText(p.application.summaryText),
      conclusion: cleanFilacLegalText(p.conclusion.summaryText),
      createdAt: new Date().toISOString(),
    });
    if (isProvisionalResult || analysisFailed) {
      toast({
        title: "Provisional FILAC Generated",
        description:
          analysisFailureMessage ??
          "Generated from completed segments while remaining segments are incomplete.",
      });
    }
    if (!isProvisionalResult && !analysisFailed) {
      completedDocIdsRef.current.add(docId);
    }
    setDuplicateMessage(null);
    setAnalysisProgress(null);
    setCurrentStage("completed");
    void fetchWorkspaceData();

    if (isProvisionalResult || analysisFailed) {
      // Q&A indexing requires final completed analysis & FILAC; keep it waiting cleanly
      setQaStatus("PENDING");
      return "COMPLETED";
    }

    setQaStatus("QUEUED");

    // Trigger decoupled background Q&A indexing without blocking FILAC availability
    void (async () => {
      try {
        const indexRes = await fetch(`/api/documents/${docId}/index`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ async: true }),
        });
        if (!indexRes.ok) {
          setQaStatus("FAILED");
          return;
        }
        const indexData = (await indexRes.json()) as {
          qaState?: { status?: string };
        };
        if (indexData.qaState?.status) {
          setQaStatus(indexData.qaState.status);
        }
        for (let tick = 0; tick < 180; tick += 1) {
          await new Promise((r) => setTimeout(r, 2500));
          const statusRes = await fetch(`/api/documents/${docId}/index`, {
            method: "GET",
            credentials: "include",
          });
          if (!statusRes.ok) break;
          const statusData = (await statusRes.json()) as { qaStatus?: string };
          if (statusData.qaStatus) {
            setQaStatus(statusData.qaStatus);
            if (statusData.qaStatus === "READY" || statusData.qaStatus === "FAILED") {
              void fetchWorkspaceData();
              break;
            }
          }
        }
      } catch {
        setQaStatus("FAILED");
      }
    })();

    return "COMPLETED";
  };

  const processFile = async (file: File) => {
    if (isUploadingRef.current) return;
    setLastSelectedFile(file);
    setIsUploading(true);
    setIsProcessing(true);
    setUploadError(null);
    setDuplicateMessage(null);
    setCurrentStage("uploading");

    const isPdf =
      file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");

    if (user && isPdf) {
      const optimisticId = `optimistic-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const optimisticItem: UploadedDocumentItem = {
        id: optimisticId,
        fileName: file.name,
        byteSize: file.size,
        pageCount: null,
        createdAt: new Date().toISOString(),
        processingStatus: "UPLOADED",
        filacStatus: "NOT_STARTED",
        qaStatus: "PENDING",
      };
      setUploadedDocuments((prev) => [optimisticItem, ...prev]);

      try {
        const formData = new FormData();
        formData.append("file", file);
        if (wordCount) {
          formData.append("wordCount", String(wordCount));
        }

        const uploadRes = await fetch("/api/documents", {
          method: "POST",
          credentials: "include",
          body: formData,
        });
        const uploadData = await safeReadJson<{
          document?: {
            id: string;
            fileName: string;
            byteSize?: number;
            pageCount?: number | null;
            createdAt?: string;
          };
          deduplicated?: boolean;
          error?: string;
        }>(uploadRes);
        if (!uploadRes.ok || !uploadData.document?.id) {
          throw new Error(uploadData.error ?? "Failed to upload PDF.");
        }

        const serverDoc = uploadData.document;
        const docId = serverDoc.id;

        // Reconcile optimistic card with canonical server record without duplication
        setUploadedDocuments((prev) => {
          const withoutDuplicate = prev.filter(
            (d) => d.id !== optimisticId && d.id !== docId
          );
          const existingServer = prev.find((d) => d.id === docId);
          const reconciled: UploadedDocumentItem = existingServer ?? {
            id: docId,
            fileName: serverDoc.fileName,
            byteSize: serverDoc.byteSize ?? file.size,
            pageCount: serverDoc.pageCount ?? null,
            createdAt: serverDoc.createdAt ?? new Date().toISOString(),
            processingStatus: "QUEUED",
            filacStatus: "NOT_STARTED",
            qaStatus: "PENDING",
          };
          return [reconciled, ...withoutDuplicate];
        });

        // Release upload lock immediately so user can upload another document
        setIsUploading(false);

        if (uploadData.deduplicated) {
          setDuplicateMessage(
            `"${uploadData.document.fileName}" was already uploaded. Reusing existing document record.`
          );
        }
        setActiveDocId(docId);

        setCurrentStage("extracting");
        const extractRes = await fetch(`/api/documents/${docId}/extract`, {
          method: "POST",
          credentials: "include",
        });
        const extractData = await safeReadJson<{
          error?: string;
          ocrRequired?: boolean;
        }>(extractRes);
        if (!extractRes.ok) {
          throw new Error(
            extractData.ocrRequired
              ? "Scanned PDF detected (OCR_REQUIRED). Text extraction requires OCR."
              : extractData.error ?? "PDF extraction failed."
          );
        }

        const outcome = await runAnalyzeFilacAndIndex(docId);
        if (outcome === "IN_PROGRESS") {
          setCurrentStage(null);
        }
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Could not process the uploaded PDF.";
        setUploadedDocuments((prev) =>
          prev.map((d) =>
            d.id === optimisticId
              ? { ...d, processingStatus: "FAILED", errorMessage: message }
              : d
          )
        );
        setUploadError(message);
        setCurrentStage(null);
        toast({
          title: "Error Processing Judgment",
          description: message,
          variant: "destructive",
        });
      } finally {
        setIsUploading(false);
        setIsProcessing(false);
      }
      return;
    }

    // Legacy DOCX / unauthenticated fallback
    const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = async () => {
        const documentDataUri = reader.result as string;
        try {
          if (user) {
            const res = await fetch("/api/summaries", {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                documentDataUri,
                fileName: file.name,
                wordCount,
              }),
            });
            const payload = (await res.json()) as {
              summary?: ActiveSummaryView;
              error?: string;
            };
            if (!res.ok || !payload.summary) {
              throw new Error(payload.error || "Failed to summarize document.");
            }
            setCurrentStage("completed");
            setActiveSummary(payload.summary);
            await fetchWorkspaceData();
          } else {
            const result = await summarizeDocument({
              documentDataUri,
              fileName: file.name,
              wordCount,
            });
            setCurrentStage("completed");
            setActiveSummary({
              id: "local-preview",
              ...result,
              application: result.analysis,
            });
          }
        } catch (err) {
          const message =
            err instanceof Error ? err.message : "Could not summarize document.";
          setUploadError(message);
          setCurrentStage(null);
          toast({
            title: "Error Summarizing Document",
            description: message,
            variant: "destructive",
          });
        } finally {
          setIsProcessing(false);
        }
      };
      reader.onerror = () => {
        setUploadError("Failed to read the selected file.");
        setCurrentStage(null);
        setIsProcessing(false);
      };
    };

    const handleResumeDocument = async (doc: UploadedDocumentItem) => {
      if (doc.filacStatus === "COMPLETED" && doc.qaStatus !== "FAILED") {
        await handleOpenDocumentWorkspace(doc);
        return;
      }
      setActiveDocId(doc.id);
      setIsProcessing(true);
      setUploadError(null);
      setDuplicateMessage(
        `Resuming "${doc.fileName}" from saved checkpoints...`
      );
      try {
        await runAnalyzeFilacAndIndex(doc.id);
        setDuplicateMessage(null);
        await fetchWorkspaceData();
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Could not resume document processing.";
        setUploadError(message);
        setCurrentStage(null);
        toast({
          title: "Resume Failed",
          description: message,
          variant: "destructive",
        });
      } finally {
        setIsProcessing(false);
      }
    };

    const handleOpenDocumentWorkspace = async (doc: UploadedDocumentItem) => {
      const matched = savedSummaries.find((s) => s.documentId === doc.id);
      if (matched) {
        setActiveSummary(matched);
        return;
      }

      try {
        const res = await fetch(`/api/documents/${doc.id}/filac`, {
          method: "GET",
          credentials: "include",
        });
        if (res.ok) {
          const data = (await res.json()) as {
            filac?: {
              summaryId: string;
              facts: { summaryText: string };
              issues: { summaryText: string };
              law: { summaryText: string };
              application: { summaryText: string };
              conclusion: { summaryText: string };
            };
          };
          if (data.filac) {
            const f = data.filac;
            setActiveSummary({
              id: f.summaryId,
              documentId: doc.id,
              facts: cleanFilacLegalText(f.facts.summaryText),
              issues: cleanFilacLegalText(f.issues.summaryText),
              law: cleanFilacLegalText(f.law.summaryText),
              analysis: cleanFilacLegalText(f.application.summaryText),
              application: cleanFilacLegalText(f.application.summaryText),
              conclusion: cleanFilacLegalText(f.conclusion.summaryText),
            });
            return;
          }
        }

        // Read-only workspace status restoration: never start new processing on open
        const statusRes = await fetch(`/api/documents/${doc.id}/analyze`, {
          method: "GET",
          credentials: "include",
        });
        if (statusRes.ok) {
          const statusData = (await statusRes.json()) as {
            job?: { status?: string; errorMessage?: string | null } | null;
            progress?: AnalysisProgressView | null;
          };
          if (statusData.progress) {
            setAnalysisProgress(statusData.progress);
          }
          if (
            statusData.job?.status === "PROCESSING" ||
            statusData.job?.status === "QUEUED"
          ) {
            setActiveDocId(doc.id);
            setCurrentStage("analyzing");
            setDuplicateMessage(
              "Document analysis is currently in progress. Restored live progress without starting a duplicate job."
            );
            void pollAnalysisUntilComplete(doc.id)
              .then(() => {
                setCurrentStage(null);
                return fetchWorkspaceData();
              })
              .catch(() => {
                setCurrentStage(null);
              });
            return;
          }
          toast({
            title: "Summary Not Ready Yet",
            description:
              statusData.job?.errorMessage ??
              `Document "${doc.fileName}" does not have a saved summary yet.`,
          });
          return;
        }

        toast({
          title: "Summary Not Generated Yet",
          description:
            doc.errorMessage ??
            `Document "${doc.fileName}" is currently in "${doc.processingStatus ?? "QUEUED"}" state.`,
        });
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : "Failed to load FILAC summary for this judgment.";
        toast({
          title: "Could Not Open Document",
          description: msg,
          variant: "destructive",
        });
      }
    };

    return (
      <AppShell
        userEmail={user?.email}
        authLoading={loading}
        onLogout={handleLogout}
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        activeCaseLabel={
          activeSummary ? "Active FILAC Workspace" : "Legal Case Summarizer"
        }
      >
        <div className="space-y-2">
          <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-muted-foreground">
            Counsel Workspace
          </p>
          <h1 className="font-serif text-3xl sm:text-4xl font-medium tracking-tight">
            {user ? `Welcome, ${user.email}` : "Legal Case Summarizer"}
          </h1>
          <p className="text-sm text-muted-foreground">
            Evidence-grounded FILAC summarization and Hybrid RAG question answering for court judgments.
          </p>
        </div>

        {user && (
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="glass-card p-4 space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                Total Judgments
              </p>
              <p className="font-serif text-2xl font-medium">
                {uploadedDocuments.length}
              </p>
            </div>
            <div className="glass-card p-4 space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                Completed FILAC
              </p>
              <p className="font-serif text-2xl font-medium">
                {
                  uploadedDocuments.filter(
                    (d) => d.filacStatus === "COMPLETED" || d.hasSummary
                  ).length
                }
              </p>
            </div>
            <div className="glass-card p-4 space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                Active Processing
              </p>
              <p className="font-serif text-2xl font-medium">
                {
                  uploadedDocuments.filter(
                    (d) =>
                      d.processingStatus === "PROCESSING" ||
                      d.processingStatus === "RESUMING" ||
                      d.processingStatus === "QUEUED" ||
                      d.processingStatus === "PAUSING"
                  ).length
                }
              </p>
            </div>
            <div className="glass-card p-4 space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">
                Q&amp;A Ready
              </p>
              <p className="font-serif text-2xl font-medium">
                {
                  uploadedDocuments.filter(
                    (d) => d.qaStatus === "READY" || d.isIndexedForQa
                  ).length
                }
              </p>
            </div>
          </div>
        )}

        {user && (
          <div className="relative">
            <Search
              className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              aria-label="Search saved case summaries"
              placeholder="Search saved FILAC summaries by facts, issues, law, application, or conclusion..."
              className="glass-input pl-10"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        )}

        <DocumentUploadCard
          isProcessing={isProcessing}
          isUploading={isUploading}
          currentStage={currentStage}
          analysisProgress={analysisProgress}
          qaStatus={qaStatus}
          completedFileName={
            uploadedDocuments.find((d) => d.id === activeDocId)?.fileName ??
            lastSelectedFile?.name ??
            null
          }
          errorMessage={uploadError}
          duplicateMessage={duplicateMessage}
          wordCount={wordCount}
          onWordCountChange={setWordCount}
          onFileSelected={processFile}
          onRetry={lastSelectedFile ? () => processFile(lastSelectedFile) : undefined}
          onStop={
            activeDocId
              ? () => {
                  void handleStopProcessing(activeDocId);
                }
              : undefined
          }
          onViewSummary={() => {
            if (activeDocId) {
              const targetDoc = uploadedDocuments.find((d) => d.id === activeDocId);
              if (targetDoc) {
                void handleOpenDocumentWorkspace(targetDoc);
                return;
              }
            }
            const firstSummary = savedSummaries[0];
            if (firstSummary) {
              setActiveSummary(firstSummary);
            }
          }}
        />

        {user && (
          <DocumentList
            documents={uploadedDocuments}
            isLoading={isLoadingLists}
            isRefreshing={isRefreshingLists}
            error={listError}
            onSelectDocument={handleOpenDocumentWorkspace}
            onStopDocument={(doc) => {
              void handleStopProcessing(doc.id);
            }}
            onResumeDocument={(doc) => {
              void handleResumeDocument(doc);
            }}
            onRemoveDocument={(doc) => {
              setUploadedDocuments((prev) =>
                prev.filter((d) => d.id !== doc.id)
              );
            }}
            onRetry={fetchWorkspaceData}
          />
        )}

        {user && (
          <section id="summaries-section" aria-labelledby="summaries-heading" className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 id="summaries-heading" className="text-xl font-semibold">
                Saved FILAC Summaries
              </h3>
              <span className="text-xs text-muted-foreground">
                {filteredSummaries.length}{" "}
                {filteredSummaries.length === 1 ? "summary" : "summaries"}
              </span>
            </div>

            {filteredSummaries.length === 0 ? (
              <GlassCard className="p-8 text-center space-y-2">
                <FileText
                  className="w-8 h-8 mx-auto text-muted-foreground"
                  aria-hidden="true"
                />
                <p className="text-sm font-medium">
                  {searchQuery
                    ? "No summaries match your search"
                    : "No saved FILAC summaries yet"}
                </p>
                <p className="text-xs text-muted-foreground">
                  Upload a court judgment PDF above to generate your first FILAC summary.
                </p>
              </GlassCard>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {filteredSummaries.map((summary) => (
                  <GlassCard
                    key={summary.id}
                    className="p-4 flex flex-col justify-between gap-3 cursor-pointer hover:border-sky-400/50 transition-colors"
                    onClick={() => setActiveSummary(summary)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setActiveSummary(summary);
                      }
                    }}
                  >
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-semibold">FILAC Summary</span>
                        <GlassStatusBadge tone={summary.historicalMappedFromIrac ? "neutral" : "info"}>
                          {summary.historicalMappedFromIrac ? "Mapped" : "FILAC"}
                        </GlassStatusBadge>
                      </div>
                      {summary.createdAt && (
                        <p className="text-[11px] text-muted-foreground">
                          {new Date(summary.createdAt).toLocaleDateString()}
                        </p>
                      )}
                      <p className="text-xs text-muted-foreground line-clamp-4">
                        {summary.facts}
                      </p>
                    </div>
                    <span className="text-xs font-medium text-primary">
                      Open FILAC &amp; Q&amp;A →
                    </span>
                  </GlassCard>
                ))}
              </div>
            )}
          </section>
        )}

        {activeSummary && (
          <FilacWorkspace
            summary={activeSummary}
            onClose={() => setActiveSummary(null)}
          />
        )}
      </AppShell>
    );
  }
