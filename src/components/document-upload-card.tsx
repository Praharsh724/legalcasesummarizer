'use client';

import React, { useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
  RotateCcw,
  Square,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { GlassCard, GlassPanel, GlassStatusBadge } from "@/components/ui/glass";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  computeSmoothedEta,
  formatFilacStatusLabel,
  formatQaStatusLabel,
} from "@/lib/ui/processing-presentation";
import { cn } from "@/lib/utils";

export const PROCESSING_STAGES = [
  { key: "uploading", label: "Uploading document" },
  { key: "extracting", label: "Extracting document" },
  { key: "analyzing", label: "Analyzing legal content" },
  { key: "filac", label: "Generating FILAC summary" },
  { key: "indexing", label: "Indexing evidence for Q&A" },
  { key: "completed", label: "Completed" },
] as const;

export type ProcessingStageKey = (typeof PROCESSING_STAGES)[number]["key"];

export interface AnalysisProgressView {
  status: string;
  totalSegments: number;
  completedSegments: number;
  failedSegments: number;
  queuedSegments?: number;
  processingSegments?: number;
  retryingSegments?: number;
  provisionalFilacAvailable?: boolean;
  elapsedMs?: number | null;
  quotaWaitUntil: string | null;
  quotaWaitReason: string | null;
}

export interface DocumentUploadCardProps {
  isProcessing: boolean;
  isUploading?: boolean;
  currentStage: ProcessingStageKey | null;
  analysisProgress?: AnalysisProgressView | null;
  qaStatus?: string | null;
  completedFileName?: string | null;
  errorMessage: string | null;
  duplicateMessage: string | null;
  wordCount?: number;
  onWordCountChange: (value: number | undefined) => void;
  onFileSelected: (file: File) => void;
  onRetry?: () => void;
  onStop?: () => void;
  onViewSummary?: () => void;
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function validateSelectedUploadFile(file: File): string | null {
  const lower = file.name.toLowerCase();
  const isPdf = file.type === "application/pdf" || lower.endsWith(".pdf");
  const isLegacyDoc = lower.endsWith(".docx") || lower.endsWith(".doc");

  if (!isPdf && !isLegacyDoc) {
    return "Unsupported file format. Please upload a court judgment PDF (.pdf).";
  }
  if (file.size === 0) {
    return "Selected file is empty.";
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return "File exceeds the 10 MB maximum upload limit.";
  }
  return null;
}

export function DocumentUploadCard({
  isProcessing,
  isUploading = false,
  currentStage,
  analysisProgress,
  qaStatus,
  completedFileName,
  errorMessage,
  duplicateMessage,
  wordCount,
  onWordCountChange,
  onFileSelected,
  onRetry,
  onStop,
  onViewSummary,
}: DocumentUploadCardProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [selectedFileMeta, setSelectedFileMeta] = useState<{
    name: string;
    size: number;
  } | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const handleFile = (file: File | undefined) => {
    if (!file || isUploading) return;
    setSelectedFileMeta({ name: file.name, size: file.size });
    const err = validateSelectedUploadFile(file);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    onFileSelected(file);
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  };

  const activeStageIndex = currentStage
    ? PROCESSING_STAGES.findIndex((s) => s.key === currentStage)
    : -1;

  const displayError = validationError ?? errorMessage;

  return (
    <GlassCard id="upload-section" className="p-5 sm:p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h3 className="font-serif text-xl font-medium">
            Bring your legal documents into focus.
          </h3>
          <p className="text-sm text-muted-foreground">
            Upload a court judgment to generate structured FILAC analysis and evidence-grounded legal insights.
          </p>
        </div>
        {selectedFileMeta && (
          <GlassStatusBadge
            tone="info"
            icon={<FileText className="w-3.5 h-3.5" aria-hidden="true" />}
          >
            {selectedFileMeta.name} ({formatBytes(selectedFileMeta.size)})
          </GlassStatusBadge>
        )}
      </div>

      <div
        role="button"
        tabIndex={isUploading ? -1 : 0}
        aria-label="Upload PDF document by clicking or dragging and dropping"
        aria-disabled={isUploading}
        onClick={() => !isUploading && inputRef.current?.click()}
        onKeyDown={(e) => {
          if (!isUploading && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!isUploading) setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          if (isUploading) return;
          handleFile(e.dataTransfer.files?.[0]);
        }}
        className={cn(
          "glass-panel flex flex-col items-center justify-center text-center p-6 sm:p-8 border-2 border-dashed transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          isDragging
            ? "border-sky-400 bg-sky-500/10"
            : "border-slate-300/60 dark:border-slate-600/60 hover:border-sky-400/70",
          isUploading && "opacity-70 cursor-not-allowed"
        )}
      >
        {isUploading ? (
          <Loader2
            className="w-8 h-8 mb-3 text-sky-500 animate-spin"
            aria-hidden="true"
          />
        ) : (
          <Upload
            className="w-8 h-8 mb-3 text-muted-foreground"
            aria-hidden="true"
          />
        )}
        <p className="text-sm font-medium">
          {isUploading
            ? "Uploading court judgment..."
            : "Click to browse or drag and drop your PDF here"}
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          Primary: PDF (.pdf) • Legacy fallback: DOCX/DOC • Max 10 MB
        </p>
      </div>

      <input
        ref={inputRef}
        id="file-upload"
        type="file"
        className="hidden"
        accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        disabled={isProcessing}
        onChange={(e) => {
          handleFile(e.target.files?.[0]);
          e.target.value = "";
        }}
      />

      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div className="w-full sm:w-56 space-y-1.5">
          <Label htmlFor="word-count" className="text-xs">
            Target Summary Words (Optional)
          </Label>
          <Input
            id="word-count"
            type="number"
            min={50}
            max={5000}
            placeholder="e.g., 500"
            className="glass-input"
            value={wordCount ?? ""}
            onChange={(e) =>
              onWordCountChange(
                e.target.value ? parseInt(e.target.value, 10) : undefined
              )
            }
            disabled={isProcessing}
          />
        </div>

        <Button
          type="button"
          disabled={isUploading}
          onClick={() => inputRef.current?.click()}
          className="w-full sm:w-auto"
        >
          {isUploading ? (
            <>
              <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
              Uploading...
            </>
          ) : (
            <>
              <Upload className="w-4 h-4 mr-2" aria-hidden="true" />
              Select Judgment PDF
            </>
          )}
        </Button>
      </div>

      {currentStage === "completed" && !isProcessing ? (
        <GlassPanel
          aria-live="polite"
          className="p-4 space-y-3 border-emerald-500/30 bg-emerald-500/5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <GlassStatusBadge tone="success" icon={<CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />}>
                  Document Status: COMPLETED
                </GlassStatusBadge>
                <GlassStatusBadge tone="success" icon={<CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />}>
                  Legal Case Summary: COMPLETED
                </GlassStatusBadge>
              </div>
              {completedFileName && (
                <p className="text-xs font-medium text-foreground">
                  {completedFileName}
                </p>
              )}
              <p className="text-sm text-foreground">
                Your legal judgment has been successfully analyzed. Your FILAC summary is ready to view.
              </p>
            </div>
            {onViewSummary && (
              <div className="flex items-center gap-2 shrink-0">
                <Button type="button" size="sm" onClick={onViewSummary}>
                  View Summary
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={onViewSummary}>
                  Reopen Workspace
                </Button>
              </div>
            )}
          </div>

          <div className="pt-2 border-t border-border/50 space-y-1 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                Case-Based Q&amp;A: {formatQaStatusLabel(qaStatus ?? "PENDING")}
              </span>
            </div>
            {qaStatus === "FAILED" ? (
              <p className="text-rose-700 dark:text-rose-300">
                Case-Based Q&amp;A indexing could not complete. Your saved FILAC Legal Summary remains ready to view.
              </p>
            ) : qaStatus !== "READY" ? (
              <p className="text-muted-foreground">
                Your legal summary is ready. We are preparing document indexing for Case-Based Q&amp;A. You can use your summary while this process continues.
              </p>
            ) : null}
          </div>
        </GlassPanel>
      ) : currentStage ? (
        <GlassPanel
          aria-live="polite"
          className="p-3 sm:p-4 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Processing Pipeline
            </p>
            {isProcessing && onStop && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 px-2.5 text-xs border-rose-500/40 text-rose-700 hover:bg-rose-500/10 dark:text-rose-200"
                onClick={onStop}
              >
                <Square className="w-3 h-3 mr-1.5 fill-current" aria-hidden="true" />
                Stop Processing
              </Button>
            )}
          </div>
          <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {PROCESSING_STAGES.map((stage, idx) => {
              const isDone =
                currentStage === "completed" || idx < activeStageIndex;
              const isCurrent =
                idx === activeStageIndex && currentStage !== "completed";
              return (
                <li
                  key={stage.key}
                  className={cn(
                    "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-xs border",
                    isDone
                      ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-800 dark:text-emerald-200"
                      : isCurrent
                      ? "bg-sky-500/15 border-sky-400/40 text-sky-900 dark:text-sky-100 font-medium"
                      : "border-transparent text-muted-foreground"
                  )}
                >
                  {isDone ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  ) : isCurrent ? (
                    <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin" aria-hidden="true" />
                  ) : (
                    <span className="w-3.5 h-3.5 rounded-full border border-current shrink-0 inline-block opacity-50" />
                  )}
                  <span>
                    {idx + 1}. {stage.label}
                  </span>
                </li>
              );
            })}
          </ol>
          {isProcessing &&
            (currentStage === "analyzing" ||
              (analysisProgress && analysisProgress.totalSegments > 1)) && (
              <p className="text-xs text-muted-foreground leading-relaxed">
                Your document is large and requires additional processing time. We are carefully analyzing its contents and preparing your legal summary. Please wait while processing continues.
              </p>
            )}
          {analysisProgress && analysisProgress.totalSegments > 0 && (
            <div className="space-y-2 pt-1 text-xs text-muted-foreground">
              <div className="w-full h-1.5 rounded-full bg-border/60 overflow-hidden">
                <div
                  className="h-full bg-sky-500 transition-all duration-300"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        (analysisProgress.completedSegments /
                          Math.max(1, analysisProgress.totalSegments)) *
                          100
                      )
                    )}%`,
                  }}
                />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">
                    Legal Case Summary:{" "}
                    {formatFilacStatusLabel(
                      analysisProgress.provisionalFilacAvailable
                        ? "PROVISIONAL"
                        : analysisProgress.status
                    )}
                  </span>
                  <span>
                    ({analysisProgress.completedSegments} of{" "}
                    {analysisProgress.totalSegments} sections)
                  </span>
                  {typeof analysisProgress.retryingSegments === "number" &&
                    analysisProgress.retryingSegments > 0 && (
                      <span className="text-amber-700 dark:text-amber-300">
                        • Continuing processing
                      </span>
                    )}
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground/80">
                    {
                      computeSmoothedEta({
                        totalSegments: analysisProgress.totalSegments,
                        completedSegments: analysisProgress.completedSegments,
                        failedSegments: analysisProgress.failedSegments,
                        elapsedMs: analysisProgress.elapsedMs,
                        quotaWaitUntil: analysisProgress.quotaWaitUntil,
                      }).label
                    }
                  </span>
                </div>
              </div>
            </div>
          )}
          {qaStatus && (
            <div className="space-y-1 pt-2 border-t border-border/40 text-xs text-muted-foreground">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  Case-Based Q&amp;A:
                </span>
                <span>{formatQaStatusLabel(qaStatus)}</span>
              </div>
              {qaStatus !== "READY" && qaStatus !== "FAILED" && (
                <p className="text-[11px] text-muted-foreground">
                  We are preparing document indexing for Case-Based Q&amp;A. You can use your legal summary while this process continues.
                </p>
              )}
            </div>
          )}
        </GlassPanel>
      ) : null}

      {duplicateMessage && currentStage !== "completed" && (
        <div
          role="status"
          className="rounded-lg border border-sky-400/40 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-900 dark:text-sky-100"
        >
          {duplicateMessage}
        </div>
      )}

      {displayError && (
        <div
          role="alert"
          className="rounded-lg border border-rose-400/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-900 dark:text-rose-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
        >
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{displayError}</span>
          </span>
          {onRetry && !validationError && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onRetry}
              className="shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
              Retry
            </Button>
          )}
        </div>
      )}
    </GlassCard>
  );
}
