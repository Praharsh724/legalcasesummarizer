'use client';

import React, { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileText,
  Loader2,
  ScanText,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  GlassCard,
  GlassStatusBadge,
  type StatusTone,
} from "@/components/ui/glass";
import { JellyRadio } from "@/components/ui/jelly-radio";
import {
  deriveDocumentCardStatus,
} from "@/lib/ui/processing-presentation";
import { cn } from "@/lib/utils";

export interface UploadedDocumentItem {
  id: string;
  fileName: string;
  byteSize: number;
  pageCount?: number | null;
  createdAt: string | Date;
  processingStatus: string | null;
  hasSummary?: boolean;
  isIndexedForQa?: boolean;
  filacStatus?: string;
  qaStatus?: string;
  segmentSummary?: {
    totalSegments: number;
    completedSegments: number;
    failedSegments: number;
  } | null;
  errorMessage?: string | null;
}

interface DocumentListProps {
  documents: UploadedDocumentItem[];
  isLoading: boolean;
  isRefreshing?: boolean;
  error: string | null;
  onSelectDocument: (doc: UploadedDocumentItem) => void;
  onStopDocument?: (doc: UploadedDocumentItem) => void;
  onResumeDocument?: (doc: UploadedDocumentItem) => void;
  onRemoveDocument?: (doc: UploadedDocumentItem) => void;
  onRetry?: () => void;
}

function getStatusMeta(doc: UploadedDocumentItem): {
  label: string;
  tone: StatusTone;
  icon: React.ReactNode;
  filacLabel: string;
  qaLabel: string;
} {
  const card = deriveDocumentCardStatus(doc);
  if (card.documentLabel === "OCR Required") {
    return {
      label: card.documentLabel,
      tone: card.documentTone,
      icon: <ScanText className="w-3.5 h-3.5" aria-hidden="true" />,
      filacLabel: card.filacLabel,
      qaLabel: card.qaLabel,
    };
  }
  switch (card.documentTone) {
    case "success":
      return {
        label: card.documentLabel,
        tone: "success",
        icon: <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />,
        filacLabel: card.filacLabel,
        qaLabel: card.qaLabel,
      };
    case "info": {
      const isActivelyRunning =
        card.documentLabel === "Processing" ||
        card.documentLabel === "Finalizing" ||
        card.documentLabel === "Pausing..." ||
        card.documentLabel === "Resuming" ||
        doc.processingStatus === "PROCESSING";
      return {
        label: card.documentLabel,
        tone: "info",
        icon: isActivelyRunning ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
        ) : (
          <FileText className="w-3.5 h-3.5" aria-hidden="true" />
        ),
        filacLabel: card.filacLabel,
        qaLabel: card.qaLabel,
      };
    }
    case "danger":
      return {
        label: card.documentLabel,
        tone: "danger",
        icon: <XCircle className="w-3.5 h-3.5" aria-hidden="true" />,
        filacLabel: card.filacLabel,
        qaLabel: card.qaLabel,
      };
    default:
      return {
        label: card.documentLabel,
        tone: "neutral",
        icon: <Clock className="w-3.5 h-3.5" aria-hidden="true" />,
        filacLabel: card.filacLabel,
        qaLabel: card.qaLabel,
      };
  }
}

export function DocumentList({
  documents,
  isLoading,
  isRefreshing = false,
  error,
  onSelectDocument,
  onStopDocument,
  onResumeDocument,
  onRemoveDocument,
  onRetry,
}: DocumentListProps) {
  const [viewMode, setViewMode] = useState<"Grid" | "List">("Grid");

  return (
    <section id="documents-section" aria-labelledby="documents-heading" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="documents-heading" className="font-serif text-2xl font-medium">
          Uploaded Judgments
        </h3>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          {isRefreshing && (
            <span className="inline-flex items-center gap-1">
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              Refreshing...
            </span>
          )}
          <span>
            {documents.length} document{documents.length === 1 ? "" : "s"}
          </span>
          {documents.length > 0 && (
            <JellyRadio
              items={["Grid", "List"]}
              value={viewMode}
              onChange={(val) => setViewMode(val === "List" ? "List" : "Grid")}
              chipColor="#087C72"
              activeColor="#FFFFFF"
              textColor="#FFFFFF"
              activeTextColor="#111B32"
              size="sm"
              gap={4}
              radius={12}
              ariaLabel="Document layout view"
            />
          )}
        </div>
      </div>

      {error && documents.length > 0 && (
        <GlassCard role="alert" className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-amber-500/30">
          <span className="flex items-center gap-2 text-xs text-amber-800 dark:text-amber-200">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </span>
          {onRetry && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          )}
        </GlassCard>
      )}

      {isLoading && documents.length === 0 ? (
        <GlassCard className="p-6 flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          <span>Loading uploaded judgments...</span>
        </GlassCard>
      ) : error && documents.length === 0 ? (
        <GlassCard role="alert" className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <span className="flex items-center gap-2 text-sm text-rose-700 dark:text-rose-200">
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </span>
          {onRetry && (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          )}
        </GlassCard>
      ) : documents.length === 0 ? (
        <GlassCard className="p-8 text-center space-y-2">
          <FileText className="w-8 h-8 mx-auto text-muted-foreground" aria-hidden="true" />
          <p className="text-sm font-medium">No uploaded judgment PDFs yet</p>
          <p className="text-xs text-muted-foreground">
            Upload a court judgment above to generate a FILAC summary and enable case Q&amp;A.
          </p>
        </GlassCard>
      ) : (
        <div
          className={cn(
            "grid gap-4",
            viewMode === "Grid" ? "grid-cols-1 md:grid-cols-2" : "grid-cols-1"
          )}
        >
          {documents.map((doc) => {
            const meta = getStatusMeta(doc);
            return (
              <GlassCard
                key={doc.id}
                className="p-4 flex flex-col justify-between gap-3"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h4 className="font-medium text-sm truncate" title={doc.fileName}>
                      {doc.fileName}
                    </h4>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {(doc.byteSize / 1024).toFixed(1)} KB
                      {doc.pageCount ? ` • ${doc.pageCount} pages` : ""}
                      {" • "}
                      {new Date(doc.createdAt).toLocaleDateString()}
                    </p>
                  </div>
                  <GlassStatusBadge tone={meta.tone} icon={meta.icon}>
                    {meta.label}
                  </GlassStatusBadge>
                </div>

                <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/50">
                  <div className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
                    <span>Legal Summary: {meta.filacLabel}</span>
                    <span aria-hidden="true">•</span>
                    <span>Case-Based Q&amp;A: {meta.qaLabel}</span>
                    {doc.segmentSummary && doc.segmentSummary.totalSegments > 0 && (
                      <>
                        <span aria-hidden="true">•</span>
                        <span>
                          Progress: {doc.segmentSummary.completedSegments}/
                          {doc.segmentSummary.totalSegments} sections
                        </span>
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {doc.processingStatus === "PAUSING" && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled
                      >
                        Pausing...
                      </Button>
                    )}
                    {(doc.processingStatus === "PROCESSING" ||
                      doc.processingStatus === "RESUMING" ||
                      doc.processingStatus === "QUEUED" ||
                      (doc.filacStatus === "PROCESSING" &&
                        doc.processingStatus !== "PAUSED" &&
                        doc.processingStatus !== "PAUSING")) &&
                      onStopDocument && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="border-amber-500/40 text-amber-800 hover:bg-amber-500/10 dark:text-amber-200"
                          onClick={() => onStopDocument(doc)}
                        >
                          Pause
                        </Button>
                      )}
                    {onResumeDocument &&
                      doc.processingStatus !== "PROCESSING" &&
                      doc.processingStatus !== "RESUMING" &&
                      doc.processingStatus !== "QUEUED" &&
                      doc.processingStatus !== "PAUSING" &&
                      doc.processingStatus !== "UPLOADED" &&
                      doc.filacStatus !== "PROCESSING" &&
                      doc.filacStatus !== "FINALIZING" &&
                      !doc.errorMessage?.startsWith("OCR_REQUIRED") &&
                      doc.processingStatus !== "OCR_REQUIRED" &&
                      (doc.filacStatus !== "COMPLETED" ||
                        doc.qaStatus === "FAILED") &&
                      !doc.id.startsWith("optimistic-") && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="border-sky-500/40 text-sky-700 hover:bg-sky-500/10 dark:text-sky-200"
                          onClick={() => onResumeDocument(doc)}
                        >
                          {doc.processingStatus === "FAILED" ? "Retry" : "Resume"}
                        </Button>
                      )}
                    {doc.id.startsWith("optimistic-") &&
                      doc.processingStatus === "FAILED" &&
                      onRemoveDocument && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => onRemoveDocument(doc)}
                        >
                          Remove
                        </Button>
                      )}
                    {!doc.id.startsWith("optimistic-") && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => onSelectDocument(doc)}
                      >
                        {doc.filacStatus === "COMPLETED" ? "View Summary" : "Open Workspace"}
                      </Button>
                    )}
                  </div>
                </div>
              </GlassCard>
            );
          })}
        </div>
      )}
    </section>
  );
}
