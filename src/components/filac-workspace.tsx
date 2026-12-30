'use client';

import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Download,
  HelpCircle,
  Loader2,
  MessageSquareText,
  RotateCcw,
  Send,
  ShieldAlert,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  GlassCard,
  GlassPanel,
  GlassStatusBadge,
  type StatusTone,
} from "@/components/ui/glass";
import { Input } from "@/components/ui/input";
import { JellyRadio } from "@/components/ui/jelly-radio";
import type {
  FilacSection,
  FilacSummaryPayload,
  FilacValidationStatus,
} from "@/lib/ai/schemas/filac-summary.schema";
import {
  cleanFilacLegalText,
  formatFilacStatusLabel,
  formatQaStatusLabel,
} from "@/lib/ui/processing-presentation";

export interface ActiveSummaryView {
  id: string;
  documentId?: string | null;
  facts: string;
  issues: string;
  law: string;
  analysis: string;
  application?: string;
  conclusion: string;
  historicalMappedFromIrac?: boolean;
  createdAt?: string | Date;
}

export interface RagCitationItem {
  sourceType: "FILAC_KNOWLEDGE" | "ORIGINAL_EVIDENCE";
  documentId: string;
  documentName: string;
  chunkId: string;
  filacSection: string | null;
  pageNumber: number | null;
  paragraphNumber: number | null;
  excerpt: string;
  attribution?: string | null;
}

export interface RagAnswerState {
  answer: string;
  explanation?: string;
  verificationStatus?: string;
  relevantFilacSections?: string[];
  uncertaintyOrLimitations?: string;
  citations?: RagCitationItem[];
}

type SectionTabKey = "ALL" | "FACTS" | "ISSUES" | "LAW" | "APPLICATION" | "CONCLUSION";

const SECTION_TABS: Array<{ key: SectionTabKey; label: string }> = [
  { key: "ALL", label: "All Sections" },
  { key: "FACTS", label: "Facts" },
  { key: "ISSUES", label: "Issues" },
  { key: "LAW", label: "Law" },
  { key: "APPLICATION", label: "Application" },
  { key: "CONCLUSION", label: "Conclusion" },
];

function formatAttributionLabel(attribution?: string): string {
  if (!attribution) return "Case Record";
  return attribution
    .toLowerCase()
    .split("_")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function validationTone(status?: FilacValidationStatus | string): {
  tone: StatusTone;
  icon: React.ReactNode;
} {
  switch (status) {
    case "VERIFIED":
      return {
        tone: "success",
        icon: <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />,
      };
    case "CONFLICTED":
      return {
        tone: "danger",
        icon: <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />,
      };
    case "PARTIALLY_VERIFIED":
      return {
        tone: "info",
        icon: <BookOpen className="w-3.5 h-3.5" aria-hidden="true" />,
      };
    case "NOT_AVAILABLE_IN_SOURCE":
    case "INSUFFICIENT_EVIDENCE":
      return {
        tone: "warning",
        icon: <HelpCircle className="w-3.5 h-3.5" aria-hidden="true" />,
      };
    default:
      return {
        tone: "neutral",
        icon: <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />,
      };
  }
}

export function FilacWorkspace({
  summary,
  onClose,
}: {
  summary: ActiveSummaryView;
  onClose: () => void;
}) {
  const [activeTab, setActiveTab] = useState<SectionTabKey>("ALL");
  const [filacPayload, setFilacPayload] = useState<FilacSummaryPayload | null>(null);
  const [isLoadingFilac, setIsLoadingFilac] = useState(false);
  const [workspaceFilacStatus, setWorkspaceFilacStatus] = useState<string>("COMPLETED");
  const [workspaceQaStatus, setWorkspaceQaStatus] = useState<string | null>(null);

  // Q&A state strictly scoped to the active document/summary
  const [ragQuestion, setRagQuestion] = useState("");
  const [isAskingRag, setIsAskingRag] = useState(false);
  const [ragError, setRagError] = useState<string | null>(null);
  const [ragResult, setRagResult] = useState<RagAnswerState | null>(null);

  // Reset Q&A and load structured FILAC payload + independent Q&A status when active summary/document changes
  useEffect(() => {
    setActiveTab("ALL");
    setRagQuestion("");
    setRagResult(null);
    setRagError(null);
    setFilacPayload(null);
    setWorkspaceFilacStatus("COMPLETED");
    setWorkspaceQaStatus(null);

    if (!summary.documentId) return;
    let cancelled = false;
    setIsLoadingFilac(true);

    Promise.all([
      fetch(`/api/documents/${summary.documentId}/filac`, {
        method: "GET",
        credentials: "include",
      }).then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as {
          filac?: FilacSummaryPayload;
          provisional?: boolean;
          filacStatus?: string;
          qaStatus?: string;
        };
      }),
      fetch(`/api/documents/${summary.documentId}/index`, {
        method: "GET",
        credentials: "include",
      })
        .then(async (res) => {
          if (!res.ok) return null;
          return (await res.json()) as {
            filacStatus?: string;
            qaStatus?: string;
          };
        })
        .catch(() => null),
    ])
      .then(([filacData, indexData]) => {
        if (cancelled) return;
        if (filacData?.filac) {
          setFilacPayload(filacData.filac);
          if (filacData.filac.status === "PROVISIONAL" || filacData.filac.isProvisional || filacData.provisional) {
            setWorkspaceFilacStatus("PROVISIONAL");
          } else {
            setWorkspaceFilacStatus(filacData.filacStatus ?? "COMPLETED");
          }
        }
        const resolvedQa = indexData?.qaStatus ?? filacData?.qaStatus ?? null;
        if (resolvedQa) {
          setWorkspaceQaStatus(resolvedQa);
        }
      })
      .catch(() => {
        // Fallback silently to summary text fields
      })
      .finally(() => {
        if (!cancelled) setIsLoadingFilac(false);
      });

    return () => {
      cancelled = true;
    };
  }, [summary.id, summary.documentId]);

  const applicationText = summary.application ?? summary.analysis;

  const fallbackSections: Record<Exclude<SectionTabKey, "ALL">, FilacSection> = {
    FACTS: {
      key: "FACTS",
      title: "Facts",
      summaryText: summary.facts,
      claims: [],
      validationStatus: "UNVERIFIED",
      missingEvidenceNotes: [],
    },
    ISSUES: {
      key: "ISSUES",
      title: "Issues",
      summaryText: summary.issues,
      claims: [],
      validationStatus: "UNVERIFIED",
      missingEvidenceNotes: [],
    },
    LAW: {
      key: "LAW",
      title: "Law",
      summaryText: summary.law,
      claims: [],
      validationStatus: "UNVERIFIED",
      missingEvidenceNotes: [],
    },
    APPLICATION: {
      key: "APPLICATION",
      title: "Application",
      summaryText: applicationText,
      claims: [],
      validationStatus: "UNVERIFIED",
      missingEvidenceNotes: [],
    },
    CONCLUSION: {
      key: "CONCLUSION",
      title: "Conclusion",
      summaryText: summary.conclusion,
      claims: [],
      validationStatus: "UNVERIFIED",
      missingEvidenceNotes: [],
    },
  };

  const resolvedSections: Record<Exclude<SectionTabKey, "ALL">, FilacSection> =
    filacPayload
      ? {
          FACTS: filacPayload.facts,
          ISSUES: filacPayload.issues,
          LAW: filacPayload.law,
          APPLICATION: filacPayload.application,
          CONCLUSION: filacPayload.conclusion,
        }
      : fallbackSections;

  const visibleKeys: Array<Exclude<SectionTabKey, "ALL">> =
    activeTab === "ALL"
      ? ["FACTS", "ISSUES", "LAW", "APPLICATION", "CONCLUSION"]
      : [activeTab];

  const handleAskQuestion = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const q = ragQuestion.trim();
    if (q.length < 3) return;
    setIsAskingRag(true);
    setRagError(null);
    setRagResult(null);

    try {
      const endpoint = summary.documentId
        ? `/api/documents/${summary.documentId}/rag/query`
        : "/api/rag/query";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ question: q }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error ?? "Failed to retrieve case answer.");
      }

      if (summary.documentId) {
        setRagResult({
          answer: data.answer,
          explanation: data.explanation,
          verificationStatus: data.verificationStatus,
          relevantFilacSections: data.relevantFilacSections,
          uncertaintyOrLimitations: data.uncertaintyOrLimitations,
          citations: data.citations,
        });
      } else {
        setRagResult({
          answer: data.response?.answer ?? "No answer returned.",
          explanation: data.response?.modelAnalysis,
          verificationStatus: data.passagesRetrieved === 0 ? "INSUFFICIENT_EVIDENCE" : "PARTIALLY_VERIFIED",
          uncertaintyOrLimitations: data.response?.limitationsOrGaps,
          citations: data.response?.citations,
        });
      }
    } catch (err) {
      setRagError(
        err instanceof Error ? err.message : "Failed to query legal knowledge."
      );
    } finally {
      setIsAskingRag(false);
    }
  };

  const handleDownload = () => {
    const content = `Case Summary (FILAC)\n====================\n\nFacts\n-----\n${resolvedSections.FACTS.summaryText}\n\nIssues\n------\n${resolvedSections.ISSUES.summaryText}\n\nLaw\n---\n${resolvedSections.LAW.summaryText}\n\nApplication\n-----------\n${resolvedSections.APPLICATION.summaryText}\n\nConclusion\n----------\n${resolvedSections.CONCLUSION.summaryText}`;
    const blob = new Blob([content], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "filac-case-summary.txt";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const overallBadge = validationTone(
    filacPayload?.overallValidationStatus ?? "UNVERIFIED"
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="filac-workspace-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-slate-950/60 backdrop-blur-sm"
    >
      <GlassCard className="glass-modal w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 p-4 sm:p-6 border-b border-border/60">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="filac-workspace-title" className="font-serif text-xl sm:text-2xl font-medium">
                {filacPayload?.caseMetadata.caseTitle || "FILAC Case Workspace"}
              </h2>
              {summary.historicalMappedFromIrac && (
                <GlassStatusBadge tone={overallBadge.tone} icon={overallBadge.icon}>
                  Historical (Mapped to FILAC)
                </GlassStatusBadge>
              )}
              {(filacPayload?.status === "PROVISIONAL" || filacPayload?.isProvisional) && (
                <GlassStatusBadge tone="warning">
                  Preliminary Summary
                </GlassStatusBadge>
              )}
              {filacPayload?.status === "COMPLETED" && !filacPayload?.isProvisional && (
                <GlassStatusBadge tone="success">
                  Final Summary
                </GlassStatusBadge>
              )}
            </div>
            {(filacPayload?.status === "PROVISIONAL" || filacPayload?.isProvisional) && (
              <p className="text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded px-2.5 py-1.5">
                This preliminary summary is based on completed sections while remaining document review continues.
              </p>
            )}
            {filacPayload?.caseMetadata && (
              <p className="text-xs text-muted-foreground">
                {[
                  filacPayload.caseMetadata.courtName,
                  filacPayload.caseMetadata.caseNumber,
                  filacPayload.caseMetadata.judgmentDate,
                ]
                  .filter(Boolean)
                  .join(" • ")}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button type="button" variant="outline" size="sm" onClick={handleDownload}>
              <Download className="w-4 h-4 sm:mr-1.5" aria-hidden="true" />
              <span className="hidden sm:inline">Export</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close workspace"
              onClick={onClose}
            >
              <X className="w-4 h-4" />
            </Button>
          </div>
        </div>

        {/* Accessible FILAC Section Selector (JellyRadio) */}
        <div className="px-4 sm:px-6 py-2.5 border-b border-border/50">
          <JellyRadio
            items={SECTION_TABS.map((t) => ({ label: t.label, value: t.key }))}
            value={activeTab}
            onChange={(val) => setActiveTab(val as SectionTabKey)}
            chipColor="#087C72"
            activeColor="#FFFFFF"
            textColor="#FFFFFF"
            activeTextColor="#111B32"
            size="sm"
            gap={6}
            radius={14}
            ariaLabel="FILAC summary sections"
          />
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6">
          {isLoadingFilac && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              <span>Loading structured FILAC evidence references...</span>
            </div>
          )}

          {/* Independent Workflow Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <GlassPanel className="p-3.5 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Legal Case Summary
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {workspaceFilacStatus === "PROVISIONAL"
                    ? "Preliminary summary from completed sections"
                    : "Validated FILAC summary saved"}
                </p>
              </div>
              <GlassStatusBadge
                tone={workspaceFilacStatus === "PROVISIONAL" ? "warning" : "success"}
                icon={
                  workspaceFilacStatus === "PROVISIONAL" ? (
                    <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  )
                }
              >
                {formatFilacStatusLabel(workspaceFilacStatus)}
              </GlassStatusBadge>
            </GlassPanel>

            <GlassPanel className="p-3.5 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Case-Based Q&amp;A
                </p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {workspaceQaStatus === "READY"
                    ? "Indexed and ready for questions"
                    : workspaceQaStatus === "INDEXING" ||
                        workspaceQaStatus === "VALIDATING" ||
                        workspaceQaStatus === "RETRY_WAITING"
                      ? "Indexing judgment evidence in background"
                      : workspaceQaStatus === "FAILED"
                        ? "Indexing could not complete"
                        : "Document indexing is pending"}
                </p>
              </div>
              <GlassStatusBadge
                tone={
                  workspaceQaStatus === "READY"
                    ? "success"
                    : workspaceQaStatus === "FAILED"
                      ? "danger"
                      : workspaceQaStatus === "INDEXING" ||
                          workspaceQaStatus === "VALIDATING" ||
                          workspaceQaStatus === "RETRY_WAITING"
                        ? "info"
                        : "neutral"
                }
                icon={
                  workspaceQaStatus === "READY" ? (
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : workspaceQaStatus === "INDEXING" ||
                      workspaceQaStatus === "VALIDATING" ||
                      workspaceQaStatus === "RETRY_WAITING" ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : workspaceQaStatus === "FAILED" ? (
                    <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <HelpCircle className="w-3.5 h-3.5" aria-hidden="true" />
                  )
                }
              >
                {formatQaStatusLabel(workspaceQaStatus ?? "READY")}
              </GlassStatusBadge>
            </GlassPanel>
          </div>

          {/* FILAC Sections */}
          <div className="space-y-4">
            {visibleKeys.map((key) => {
              const sec = resolvedSections[key];
              return (
                <GlassPanel key={key} className="p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-base font-semibold">{sec.title}</h3>
                  </div>

                  <p className="text-sm leading-relaxed text-foreground/90 whitespace-pre-line">
                    {cleanFilacLegalText(sec.summaryText)}
                  </p>

                  {sec.claims.length > 0 && (
                    <div className="space-y-2 pt-2 border-t border-border/50">
                      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                        Grounded Claims &amp; Attribution
                      </p>
                      {sec.claims.map((claim) => {
                        const isParty =
                          claim.attribution === "PARTY_ALLEGATION" ||
                          claim.attribution === "COUNSEL_ARGUMENT";
                        return (
                          <div
                            key={claim.claimId}
                            className="rounded-lg border border-border/60 p-3 space-y-1.5 text-xs bg-background/40"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <GlassStatusBadge
                                tone={isParty ? "warning" : "info"}
                              >
                                {formatAttributionLabel(claim.attribution)}
                              </GlassStatusBadge>
                            </div>
                            <p className="text-sm text-foreground">{claim.statement}</p>
                            {claim.evidenceReferences.length > 0 && (
                              <div className="space-y-1 pt-1">
                                {claim.evidenceReferences.map((ref, idx) => (
                                  <p
                                    key={`${ref.findingId}-${idx}`}
                                    className="text-xs text-muted-foreground border-l-2 border-sky-400/50 pl-2"
                                  >
                                    <span className="font-medium text-foreground">
                                      Page {ref.pageNumber}
                                      {ref.paragraphNumber !== null
                                        ? `, Para ${ref.paragraphNumber}`
                                        : ""}
                                      :
                                    </span>{" "}
                                    “{ref.sourcePassage}”
                                  </p>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                </GlassPanel>
              );
            })}
          </div>

          {/* Case-Based Hybrid RAG Q&A */}
          <GlassPanel className="p-4 space-y-3 border-sky-400/30">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <MessageSquareText className="w-4 h-4 text-sky-500" aria-hidden="true" />
                <h3 className="text-base font-semibold">
                  Case-Based Legal Q&amp;A (FILAC Hybrid RAG)
                </h3>
              </div>
              {workspaceQaStatus && workspaceQaStatus !== "READY" && (
                <GlassStatusBadge
                  tone={
                    workspaceQaStatus === "FAILED"
                      ? "danger"
                      : workspaceQaStatus === "INDEXING" ||
                          workspaceQaStatus === "VALIDATING" ||
                          workspaceQaStatus === "RETRY_WAITING"
                        ? "info"
                        : "neutral"
                  }
                >
                  {formatQaStatusLabel(workspaceQaStatus)}
                </GlassStatusBadge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {workspaceQaStatus && workspaceQaStatus !== "READY"
                ? workspaceQaStatus === "FAILED"
                  ? "Document indexing for Q&A could not complete. Your saved FILAC Legal Summary remains available above."
                  : workspaceQaStatus === "INDEXING" ||
                      workspaceQaStatus === "VALIDATING" ||
                      workspaceQaStatus === "RETRY_WAITING"
                    ? "Document evidence is currently being indexed for Case-Based Q&A."
                    : "Waiting to start: document indexing for Case-Based Q&A is pending."
                : "Ask a question grounded in this judgment’s FILAC findings and original page/paragraph evidence."}
            </p>

            {(workspaceQaStatus === null || workspaceQaStatus === "READY") && (
              <div className="flex flex-wrap gap-1.5">
                {[
                  "What are the material facts and dates?",
                  "What legal issues did the court frame?",
                  "What was the final holding and relief?",
                ].map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => setRagQuestion(prompt)}
                    disabled={isAskingRag}
                    className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:border-[#C5AD83] transition-colors"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            )}

            <form onSubmit={handleAskQuestion} className="flex flex-col sm:flex-row gap-2">
              <Input
                aria-label="Ask a legal question about this case"
                placeholder="Ask about facts, issues, statutes, reasoning, or outcome..."
                className="glass-input flex-1"
                value={ragQuestion}
                onChange={(e) => setRagQuestion(e.target.value)}
                disabled={
                  isAskingRag ||
                  (workspaceQaStatus !== null && workspaceQaStatus !== "READY")
                }
              />
              <Button
                type="submit"
                disabled={
                  isAskingRag ||
                  ragQuestion.trim().length < 3 ||
                  (workspaceQaStatus !== null && workspaceQaStatus !== "READY")
                }
                className="shrink-0"
              >
                {isAskingRag ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-1.5 animate-spin" aria-hidden="true" />
                    Searching...
                  </>
                ) : (
                  <>
                    <Send className="w-4 h-4 mr-1.5" aria-hidden="true" />
                    Ask Question
                  </>
                )}
              </Button>
            </form>

            {ragError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-400/40 bg-rose-500/10 p-3 text-xs text-rose-800 dark:text-rose-200 flex items-center justify-between gap-2"
              >
                <span>{ragError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => handleAskQuestion()}
                >
                  <RotateCcw className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
                  Retry
                </Button>
              </div>
            )}

            {ragResult && (
              <div
                aria-live="polite"
                className="rounded-lg border border-border/60 bg-background/50 p-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Grounded Answer
                  </span>
                  {ragResult.verificationStatus === "INSUFFICIENT_EVIDENCE" && (
                    <GlassStatusBadge
                      tone={validationTone(ragResult.verificationStatus).tone}
                      icon={validationTone(ragResult.verificationStatus).icon}
                    >
                      Limited Evidence in Document
                    </GlassStatusBadge>
                  )}
                </div>

                <p className="text-sm leading-relaxed whitespace-pre-line">
                  {ragResult.answer}
                </p>

                {ragResult.explanation && (
                  <p className="text-xs text-muted-foreground whitespace-pre-line">
                    {ragResult.explanation}
                  </p>
                )}

                {ragResult.relevantFilacSections &&
                  ragResult.relevantFilacSections.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        FILAC Sections:
                      </span>{" "}
                      {ragResult.relevantFilacSections.join(", ")}
                    </p>
                  )}

                {ragResult.uncertaintyOrLimitations && (
                  <p className="text-xs text-amber-700 dark:text-amber-300">
                    Limitations: {ragResult.uncertaintyOrLimitations}
                  </p>
                )}

                {ragResult.citations && ragResult.citations.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-border/50">
                    <p className="text-xs font-semibold">Supporting Evidence</p>
                    {ragResult.citations.map((c, idx) => (
                      <div
                        key={`${c.chunkId}-${idx}`}
                        className="text-xs text-muted-foreground border-l-2 border-sky-400/60 pl-2.5 py-0.5"
                      >
                        <span className="font-medium text-foreground">
                          [{c.sourceType}
                          {c.filacSection ? `:${c.filacSection}` : ""}
                          {c.pageNumber !== null ? ` • Page ${c.pageNumber}` : ""}
                          {c.paragraphNumber !== null
                            ? ` • Para ${c.paragraphNumber}`
                            : ""}
                          ]
                        </span>{" "}
                        {c.excerpt}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </GlassPanel>
        </div>
      </GlassCard>
    </div>
  );
}
