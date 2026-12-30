import crypto from "crypto";
import { consolidateLegalFindings } from "@/lib/ai/analysis/consolidation-engine";
import type { SegmentAnalysisRecord } from "@/lib/ai/analysis/section-analyzer";
import {
  AI_CONFIG,
  getDefaultChatModel,
} from "@/lib/ai/config/ai-config";
import {
  validateAndGroundFilacSection,
  validateFilacCrossSectionConsistency,
} from "@/lib/ai/filac/filac-quality-validator";
import { getAIProvider } from "@/lib/ai/providers/registry";
import {
  FILAC_SUMMARY_VERSION,
  FilacSectionLlmOutputSchema,
  FilacSectionLlmWireSchema,
  type EvidenceReference,
  type FilacCaseMetadata,
  type FilacSection,
  type FilacSectionKey,
  type FilacSummaryPayload,
} from "@/lib/ai/schemas/filac-summary.schema";
import type {
  ConsolidatedAnalysisResult,
  ConsolidatedFinding,
  FindingCategory,
} from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type { ProcessingStage } from "@/lib/ai/telemetry/groq-usage-tracker";
import type { AIProviderAdapter, AIProviderName } from "@/lib/ai/types";
import { AIProviderError } from "@/lib/ai/utils/provider-error";
import type { LegalStructureCandidates } from "@/lib/documents/structure-detector";
import type {
  DocumentChunkRepository,
  DocumentRepository,
  SummarizationJobRepository,
  SummaryRepository,
} from "@/lib/repositories/types";
import type { UsageService } from "@/lib/services/usage.service";

export class FilacGenerationError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number) {
    super(message);
    this.name = "FilacGenerationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const DEFAULT_FILAC_CONCURRENCY = 1;
export const FILAC_SECTION_MAX_OUTPUT_TOKENS = 2560;
export const FILAC_OUTPUT_TOKEN_ESCALATION_LADDER = [2560, 3072, 4096] as const;
export const STALE_FILAC_JOB_MS = 90 * 1000;

export interface GenerateFilacParams {
  documentId: string;
  userId: string;
  forceRegenerate?: boolean;
  providerName?: AIProviderName;
  providerAdapter?: AIProviderAdapter;
  maxValidationRetries?: number;
  concurrency?: number;
}

export interface GenerateFilacResult {
  deduplicated: boolean;
  payload: FilacSummaryPayload;
}

export interface FilacGenerationDeps {
  documentRepository: DocumentRepository;
  jobRepository: SummarizationJobRepository;
  chunkRepository: DocumentChunkRepository;
  summaryRepository: SummaryRepository;
  usageService?: UsageService;
}

const FILAC_STAGE_MAP: Record<FilacSectionKey, ProcessingStage> = {
  FACTS: "filac_facts",
  ISSUES: "filac_issues",
  LAW: "filac_law",
  APPLICATION: "filac_application",
  CONCLUSION: "filac_conclusion",
};

const SECTION_CATEGORY_MAP: Record<FilacSectionKey, FindingCategory[]> = {
  FACTS: ["FACTS", "PROCEDURAL_HISTORY", "PARTY_ARGUMENTS"],
  ISSUES: ["LEGAL_ISSUES"],
  LAW: ["STATUTES_AND_PROVISIONS", "CASE_LAW_AND_PRECEDENTS"],
  APPLICATION: [
    "COURT_OBSERVATIONS",
    "JUDICIAL_FINDINGS",
    "COURT_REASONING",
    "PARTY_ARGUMENTS",
    "LEGAL_ISSUES",
  ],
  CONCLUSION: ["INTERIM_OR_FINAL_DECISIONS", "JUDICIAL_FINDINGS"],
};

const FILAC_SECTION_SYSTEM_PROMPT = `You are a senior legal summarization specialist generating one section of a FILAC (Facts, Issues, Law, Application, Conclusion) case summary strictly from verified Phase 3.3 intermediate findings.

CRITICAL RULES:
1. Reference ONLY findingIds explicitly provided in the prompt. NEVER invent findingIds, citations, statutes, dates, or dispositions.
2. Distinguish party allegations / counsel arguments from established court findings and judicial reasoning.
3. In APPLICATION, explain how the court applied the law to the facts and why arguments were accepted or rejected—never present counsel's argument as the court's reasoning.
4. In CONCLUSION, do NOT infer a final disposition if the provided findings do not state one.
5. If evidence is missing or unresolved, state so clearly in missingEvidenceNotes.
6. For every claim, use ONLY the exact permitted schema enum values:
   - attribution: PARTY_ALLEGATION | COUNSEL_ARGUMENT | COURT_OBSERVATION | JUDICIAL_FINDING | PROCEDURAL_RECORD
   - category: FACTS | LEGAL_ISSUES | STATUTES_AND_PROVISIONS | CASE_LAW_AND_PRECEDENTS | PARTY_ARGUMENTS | COURT_OBSERVATIONS | JUDICIAL_FINDINGS | COURT_REASONING | PROCEDURAL_HISTORY | INTERIM_OR_FINAL_DECISIONS
   - confidence: HIGH | MEDIUM | LOW
   Never invent or abbreviate enum values, and never convert PARTY_ALLEGATION or COUNSEL_ARGUMENT into JUDICIAL_FINDING.`;

function toRecord(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

const FILAC_SYSTEM_PROMPT_HASH = crypto
  .createHash("sha256")
  .update(FILAC_SECTION_SYSTEM_PROMPT)
  .digest("hex");

const FILAC_OUTPUT_SCHEMA_HASH = crypto
  .createHash("sha256")
  .update(
    JSON.stringify({
      schemaVersion: FILAC_SUMMARY_VERSION,
      wireKeys: Object.keys(FilacSectionLlmWireSchema.shape).sort(),
      outputKeys: Object.keys(FilacSectionLlmOutputSchema.shape).sort(),
    })
  )
  .digest("hex");

export function canonicalSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalSerialize(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const entries = sortedKeys.map(
    (k) => `${JSON.stringify(k)}:${canonicalSerialize(record[k])}`
  );
  return `{${entries.join(",")}}`;
}

export function isLengthTruncationError(error: unknown): boolean {
  if (!(error instanceof AIProviderError)) return false;
  if (
    error.code === "AI_INVALID_RESPONSE" &&
    /truncated.*max_tokens|finish_reason.*length|output.*truncated/i.test(
      error.message
    )
  ) {
    return true;
  }
  if (
    error.statusCode === 400 &&
    /max[_ ]completion[_ ]tokens|max[_ ]tokens.*reached/i.test(error.message)
  ) {
    return true;
  }
  return false;
}

export function computeFilacInputFingerprint(params: {
  consolidated: ConsolidatedAnalysisResult;
  provider: string;
  modelName: string;
  documentSha256?: string | null;
  systemPromptHash?: string;
  reasoningEffort?: string;
  maxOutputTokens?: number;
}): string {
  const findingsDigest = params.consolidated.findings.map((f) => ({
    id: f.findingId,
    c: f.category,
    a: f.attribution,
    s: f.statement,
    locs: f.sourceLocations.map((l) => ({
      seg: l.sourceSegmentId,
      p: l.pageNumber,
      para: l.paragraphNumber,
      sec: l.sectionHeading,
      pass: l.supportingPassage,
    })),
  }));
  return crypto
    .createHash("sha256")
    .update(
      canonicalSerialize({
        schemaVersion: FILAC_SUMMARY_VERSION,
        documentId: params.consolidated.documentId,
        documentSha256: params.documentSha256 ?? null,
        analysisVersion: params.consolidated.analysisVersion ?? null,
        provider: params.provider,
        modelName: params.modelName,
        systemPromptHash: params.systemPromptHash ?? FILAC_SYSTEM_PROMPT_HASH,
        outputSchemaHash: FILAC_OUTPUT_SCHEMA_HASH,
        reasoningEffort:
          params.reasoningEffort ?? AI_CONFIG.groq.sectionAnalysisReasoningEffort,
        maxOutputTokens:
          params.maxOutputTokens ?? FILAC_SECTION_MAX_OUTPUT_TOKENS,
        findings: findingsDigest,
        unresolvedQuestions: params.consolidated.unresolvedQuestions,
      })
    )
    .digest("hex");
}

function buildSectionPrompt(params: {
  sectionKey: FilacSectionKey;
  findings: ConsolidatedFinding[];
  consolidated: ConsolidatedAnalysisResult;
}): string {
  const formattedFindings = params.findings
    .slice(0, 40)
    .map((f) => {
      const locs = f.sourceLocations
        .map(
          (l) =>
            `p.${l.pageNumber}${l.paragraphNumber ? ` para.${l.paragraphNumber}` : ""}`
        )
        .join(", ");
      return `- [${f.findingId}] (${f.category} | ${f.attribution} | ${locs}): ${f.statement}`;
    })
    .join("\n");

  const parts = [
    `Target FILAC Section: ${params.sectionKey}`,
  ];

  if (
    (params.sectionKey === "ISSUES" || params.sectionKey === "CONCLUSION") &&
    params.consolidated.unresolvedQuestions.length > 0
  ) {
    parts.push(
      `Unresolved Questions: ${JSON.stringify(params.consolidated.unresolvedQuestions)}`
    );
  }

  parts.push(`Grounded Phase 3.3 Findings:\n\n${formattedFindings}`);
  return parts.join("\n\n");
}

function buildCaseMetadata(params: {
  documentId: string;
  fileName: string;
  version: number;
  structure?: LegalStructureCandidates;
}): FilacCaseMetadata {
  const s = params.structure;
  return {
    caseTitle: s?.caseTitle?.value ?? null,
    courtName: s?.courtName?.value ?? null,
    caseNumber: s?.caseNumber?.value ?? null,
    judgmentDate: s?.judgmentDate?.value ?? null,
    judges: s?.judges?.value ?? [],
    parties: {
      petitioner: s?.petitioner?.value ?? null,
      respondent: s?.respondent?.value ?? null,
    },
    documentId: params.documentId,
    summaryVersion: `${FILAC_SUMMARY_VERSION}-v${params.version}`,
    generatedAt: new Date().toISOString(),
    sourceDocumentReference: params.fileName,
  };
}

export class FilacGenerationService {
  constructor(private readonly deps: FilacGenerationDeps) {}

  private async loadOwnedDocumentAndMetadata(documentId: string, userId: string) {
    const doc = await this.deps.documentRepository.findByIdForUser(
      documentId,
      userId
    );
    if (!doc) {
      throw new FilacGenerationError(
        "Document not found.",
        "DOCUMENT_NOT_FOUND",
        404
      );
    }

    const chunks = await this.deps.chunkRepository.listByDocumentForUser(
      doc.id,
      userId,
      1
    );
    const anchorChunk = chunks[0];
    const meta = toRecord(anchorChunk?.metadata);
    const consolidated = meta.phase33Consolidated as
      | ConsolidatedAnalysisResult
      | undefined;
    const structure = meta.structureCandidates as
      | LegalStructureCandidates
      | undefined;
    const versions = Array.isArray(meta.phase34FilacSummaries)
      ? (meta.phase34FilacSummaries as FilacSummaryPayload[])
      : [];
    const rawCheckpoints = toRecord(meta.phase34Checkpoints);
    const checkpointFingerprint =
      typeof rawCheckpoints.fingerprint === "string"
        ? rawCheckpoints.fingerprint
        : null;
    const checkpoints = (
      rawCheckpoints.sections && typeof rawCheckpoints.sections === "object"
        ? rawCheckpoints.sections
        : rawCheckpoints
    ) as Partial<Record<FilacSectionKey, FilacSection>>;

    return {
      doc,
      anchorChunk,
      meta,
      consolidated,
      structure,
      versions,
      checkpoints,
      checkpointFingerprint,
    };
  }

  async getFilacSummary(
    documentId: string,
    userId: string,
    version?: number
  ): Promise<FilacSummaryPayload | null> {
    const { versions } = await this.loadOwnedDocumentAndMetadata(
      documentId,
      userId
    );
    if (versions.length === 0) return null;
    if (version !== undefined) {
      return versions.find((v) => v.version === version) ?? null;
    }
    return versions[versions.length - 1] ?? null;
  }

  async listFilacVersions(documentId: string, userId: string) {
    const { versions } = await this.loadOwnedDocumentAndMetadata(
      documentId,
      userId
    );
    return versions.map((v) => ({
      summaryId: v.summaryId,
      version: v.version,
      schemaVersion: v.schemaVersion,
      status: v.status,
      overallValidationStatus: v.overallValidationStatus,
      generatedAt: v.caseMetadata.generatedAt,
    }));
  }

  async getFilacSection(
    documentId: string,
    userId: string,
    sectionKey: FilacSectionKey,
    version?: number
  ): Promise<FilacSection | null> {
    const payload = await this.getFilacSummary(documentId, userId, version);
    if (!payload) return null;
    const map: Record<FilacSectionKey, FilacSection> = {
      FACTS: payload.facts,
      ISSUES: payload.issues,
      LAW: payload.law,
      APPLICATION: payload.application,
      CONCLUSION: payload.conclusion,
    };
    return map[sectionKey];
  }

  async getFilacEvidence(
    documentId: string,
    userId: string,
    version?: number
  ): Promise<EvidenceReference[]> {
    const payload = await this.getFilacSummary(documentId, userId, version);
    if (!payload) return [];
    const allSections = [
      payload.facts,
      payload.issues,
      payload.law,
      payload.application,
      payload.conclusion,
    ];
    return allSections.flatMap((s) =>
      s.claims.flatMap((c) => c.evidenceReferences)
    );
  }

  async getFilacStatus(documentId: string, userId: string) {
    const { doc, versions, checkpoints } =
      await this.loadOwnedDocumentAndMetadata(documentId, userId);
    const job = await this.deps.jobRepository.findLatestByDocumentForUser(
      doc.id,
      userId
    );
    const latest = versions[versions.length - 1] ?? null;
    return {
      documentId: doc.id,
      jobId: job?.id ?? null,
      jobStatus: job?.status ?? null,
      latestVersion: latest?.version ?? null,
      latestFilacStatus: latest?.status ?? null,
      completedCheckpointSections: Object.keys(checkpoints),
    };
  }

  async generateFilacSummary(
    params: GenerateFilacParams
  ): Promise<GenerateFilacResult> {
    const startedAt = Date.now();
    const {
      doc,
      anchorChunk,
      meta,
      consolidated,
      structure,
      versions,
      checkpoints,
      checkpointFingerprint,
    } = await this.loadOwnedDocumentAndMetadata(
      params.documentId,
      params.userId
    );

    if (!consolidated) {
      throw new FilacGenerationError(
        "Completed Phase 3.3 hierarchical analysis is required before FILAC generation.",
        "HIERARCHICAL_ANALYSIS_REQUIRED",
        422
      );
    }

    if (this.deps.usageService) {
      await this.deps.usageService.assertWithinDailyQuota(params.userId);
    }

    const latestVersion = versions[versions.length - 1];
    if (
      !params.forceRegenerate &&
      latestVersion &&
      latestVersion.status === "COMPLETED"
    ) {
      return {
        deduplicated: true,
        payload: latestVersion,
      };
    }

    const resolvedProvider = params.providerName ?? AI_CONFIG.defaultProvider;
    const targetModelName = getDefaultChatModel(resolvedProvider);
    let job;

    if (this.deps.jobRepository.claimOrCreateProcessingJobForUser) {
      const claimResult =
        await this.deps.jobRepository.claimOrCreateProcessingJobForUser({
          documentId: doc.id,
          userId: params.userId,
          aiProvider: resolvedProvider,
          modelName: targetModelName,
          staleCutoff: new Date(Date.now() - STALE_FILAC_JOB_MS),
        });
      if (!claimResult.claimed) {
        throw new FilacGenerationError(
          `FILAC generation is already in progress for this document (job ${claimResult.job.id}).`,
          "FILAC_IN_PROGRESS",
          409
        );
      }
      job = claimResult.job;
    } else {
      job = await this.deps.jobRepository.create({
        userId: params.userId,
        documentId: doc.id,
        aiProvider: resolvedProvider,
        modelName: targetModelName,
      });

      await this.deps.jobRepository.updateStatusForUser({
        id: job.id,
        userId: params.userId,
        status: "PROCESSING",
        startedAt: new Date(),
      });
    }

    const provider =
      params.providerAdapter ?? getAIProvider(resolvedProvider);
    const totalPageCount = doc.pageCount ?? 1;
    const maxRetries = Math.max(0, Math.min(params.maxValidationRetries ?? 1, 2));

    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let modelCalls = 0;
    let retryCount = 0;
    let usedModelName: string = getDefaultChatModel(resolvedProvider);
    let usedProvider: string = provider.name;

    const sectionKeys: FilacSectionKey[] = [
      "FACTS",
      "ISSUES",
      "LAW",
      "APPLICATION",
      "CONCLUSION",
    ];
    const expectedFingerprint = computeFilacInputFingerprint({
      consolidated,
      provider: resolvedProvider,
      modelName: usedModelName,
      documentSha256: doc.sha256Hash,
    });
    const canReuseCheckpoints =
      !params.forceRegenerate && checkpointFingerprint === expectedFingerprint;

    const generatedSections: Partial<Record<FilacSectionKey, FilacSection>> = {};
    const workingCheckpoints: Partial<Record<FilacSectionKey, FilacSection>> =
      canReuseCheckpoints ? { ...checkpoints } : {};
    const concurrency = Math.max(
      1,
      Math.min(params.concurrency ?? DEFAULT_FILAC_CONCURRENCY, 2)
    );

    let checkpointChain: Promise<void> = Promise.resolve();
    const persistFilacCheckpoints = () => {
      if (!anchorChunk) return Promise.resolve();
      const checkpointPayload = {
        fingerprint: expectedFingerprint,
        sections: { ...workingCheckpoints },
      };
      checkpointChain = checkpointChain.then(async () => {
        if (this.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
          await this.deps.chunkRepository.mergeChunkMetadataKeyForUser({
            chunkId: anchorChunk.id,
            userId: params.userId,
            key: "phase34Checkpoints",
            value: checkpointPayload,
          });
        } else if (this.deps.chunkRepository.updateChunkMetadataForUser) {
          await this.deps.chunkRepository.updateChunkMetadataForUser({
            chunkId: anchorChunk.id,
            userId: params.userId,
            metadata: {
              ...meta,
              phase34Checkpoints: checkpointPayload,
            },
          });
        }
      });
      return checkpointChain;
    };

    try {
      const pendingSectionKeys: FilacSectionKey[] = [];
      for (const sectionKey of sectionKeys) {
        if (canReuseCheckpoints && workingCheckpoints[sectionKey]) {
          generatedSections[sectionKey] = workingCheckpoints[sectionKey]!;
          continue;
        }
        const relevantCategories = new Set(SECTION_CATEGORY_MAP[sectionKey]);
        const sectionFindings = consolidated.findings.filter((f) =>
          relevantCategories.has(f.category)
        );
        if (sectionFindings.length === 0) {
          const emptySection: FilacSection = {
            key: sectionKey,
            title: sectionKey.charAt(0) + sectionKey.slice(1).toLowerCase(),
            summaryText: `Not available in source: no ${sectionKey.toLowerCase()} findings were extracted from the judgment.`,
            claims: [],
            validationStatus: "NOT_AVAILABLE_IN_SOURCE",
            missingEvidenceNotes: [
              `No Phase 3.3 findings mapped to ${sectionKey}.`,
            ],
          };
          generatedSections[sectionKey] = emptySection;
          workingCheckpoints[sectionKey] = emptySection;
          continue;
        }
        pendingSectionKeys.push(sectionKey);
      }

      let cursor = 0;
      const runSectionWorker = async () => {
        while (cursor < pendingSectionKeys.length) {
          const idx = cursor;
          cursor += 1;
          const sectionKey = pendingSectionKeys[idx]!;
          const relevantCategories = new Set(SECTION_CATEGORY_MAP[sectionKey]);
          const sectionFindings = consolidated.findings.filter((f) =>
            relevantCategories.has(f.category)
          );

          let sectionResult: FilacSection | null = null;
          let lastValidationReasons: string[] = [];
          let escalationIdx = 0;
          let validationAttempt = 0;

          while (validationAttempt <= maxRetries) {
            const correction =
              validationAttempt > 0 && lastValidationReasons.length > 0
                ? `\n\nPREVIOUS ATTEMPT FAILED VALIDATION:\n- ${lastValidationReasons.join("\n- ")}`
                : "";
            const currentMaxOutputTokens =
              FILAC_OUTPUT_TOKEN_ESCALATION_LADDER[escalationIdx]!;

            let llmRes;
            try {
              llmRes = await provider.generateStructured({
                systemPrompt: FILAC_SECTION_SYSTEM_PROMPT,
                userPrompt:
                  buildSectionPrompt({
                    sectionKey,
                    findings: sectionFindings,
                    consolidated,
                  }) + correction,
                schema: FilacSectionLlmWireSchema,
                options: {
                  maxOutputTokens: currentMaxOutputTokens,
                  reasoningEffort: AI_CONFIG.groq.sectionAnalysisReasoningEffort,
                  telemetry: {
                    userId: params.userId,
                    documentId: doc.id,
                    processingStage: FILAC_STAGE_MAP[sectionKey],
                  },
                },
              });
            } catch (err) {
              if (
                isLengthTruncationError(err) &&
                escalationIdx + 1 < FILAC_OUTPUT_TOKEN_ESCALATION_LADDER.length
              ) {
                escalationIdx += 1;
                retryCount += 1;
                continue;
              }
              throw err;
            }

            modelCalls += 1;
            totalTokensIn += llmRes.usage.tokensIn;
            totalTokensOut += llmRes.usage.tokensOut;
            usedModelName = llmRes.modelName;
            usedProvider = llmRes.provider;

            if (this.deps.usageService) {
              try {
                await this.deps.usageService.recordUsage({
                  userId: params.userId,
                  provider: llmRes.provider,
                  modelName: llmRes.modelName,
                  tokensIn: llmRes.usage.tokensIn,
                  tokensOut: llmRes.usage.tokensOut,
                });
              } catch {
                // Usage persistence failure must never trigger duplicate AI requests
              }
            }

            const strictFilac = FilacSectionLlmOutputSchema.safeParse(llmRes.data);
            if (!strictFilac.success) {
              lastValidationReasons = strictFilac.error.issues.map(
                (iss) => `${iss.path.join(".")}: ${iss.message}`
              );
              if (validationAttempt < maxRetries) retryCount += 1;
              validationAttempt += 1;
              continue;
            }

            const validated = validateAndGroundFilacSection({
              sectionKey,
              llmOutput: strictFilac.data,
              consolidated,
              totalPageCount,
            });

            if (validated.valid) {
              sectionResult = validated.section;
              break;
            }

            lastValidationReasons = validated.reasons;
            if (validationAttempt < maxRetries) {
              retryCount += 1;
            }
            validationAttempt += 1;
          }

          if (!sectionResult) {
            throw new FilacGenerationError(
              `FILAC section ${sectionKey} failed evidence validation: ${lastValidationReasons.join("; ")}`,
              "FILAC_VALIDATION_FAILED",
              422
            );
          }

          generatedSections[sectionKey] = sectionResult;
          workingCheckpoints[sectionKey] = sectionResult;
          await persistFilacCheckpoints();
        }
      };

      const workerCount = Math.min(concurrency, Math.max(1, pendingSectionKeys.length));
      await Promise.all(Array.from({ length: workerCount }, () => runSectionWorker()));

      const facts = generatedSections.FACTS!;
      const issues = generatedSections.ISSUES!;
      const law = generatedSections.LAW!;
      const application = generatedSections.APPLICATION!;
      const conclusion = generatedSections.CONCLUSION!;

      const consistency = validateFilacCrossSectionConsistency({
        facts,
        issues,
        law,
        application,
        conclusion,
        consolidated,
      });

      const savedSummary = await this.deps.summaryRepository.create({
        userId: params.userId,
        documentId: doc.id,
        jobId: job.id,
        facts: facts.summaryText,
        issues: issues.summaryText,
        law: law.summaryText,
        analysis: application.summaryText, // Backward-compatible storage in `analysis` column
        conclusion: conclusion.summaryText,
      });

      const nextVersion = versions.length + 1;
      const payload: FilacSummaryPayload = {
        summaryId: savedSummary.id,
        jobId: job.id,
        version: nextVersion,
        schemaVersion: FILAC_SUMMARY_VERSION,
        status: "COMPLETED",
        isProvisional: false,
        caseMetadata: buildCaseMetadata({
          documentId: doc.id,
          fileName: doc.fileName,
          version: nextVersion,
          structure,
        }),
        facts,
        issues,
        law,
        application,
        conclusion,
        overallValidationStatus: consistency.overallValidationStatus,
        unresolvedContradictions: consolidated.conflicts.map(
          (c) => c.description
        ),
        generationMetrics: {
          modelName: usedModelName,
          provider: usedProvider,
          modelCalls,
          tokensIn: totalTokensIn,
          tokensOut: totalTokensOut,
          durationMs: Date.now() - startedAt,
          retryCount,
        },
      };

      if (anchorChunk && this.deps.chunkRepository.updateChunkMetadataForUser) {
        await this.deps.chunkRepository.updateChunkMetadataForUser({
          chunkId: anchorChunk.id,
          userId: params.userId,
          metadata: {
            ...meta,
            phase34Checkpoints: {},
            phase34FilacSummaries: [...versions, payload],
          },
        });
      }

      await this.deps.jobRepository.updateStatusForUser({
        id: job.id,
        userId: params.userId,
        status: "COMPLETED",
        completedAt: new Date(),
      });

      return {
        deduplicated: false,
        payload,
      };
    } catch (error) {
      await this.deps.jobRepository.updateStatusForUser({
        id: job.id,
        userId: params.userId,
        status: "FAILED",
        errorMessage:
          error instanceof Error
            ? error.message.slice(0, 300)
            : "FILAC generation failed.",
        completedAt: new Date(),
      });
      throw error;
    }
  }

  /**
   * Returns any previously generated provisional FILAC payload without
   * overwriting or masking a completed final FILAC summary.
   */
  async getProvisionalFilacSummary(
    documentId: string,
    userId: string
  ): Promise<FilacSummaryPayload | null> {
    const { meta } = await this.loadOwnedDocumentAndMetadata(
      documentId,
      userId
    );
    const provisional = meta.phase34ProvisionalFilac as
      | FilacSummaryPayload
      | undefined;
    return provisional ?? null;
  }

  /**
   * Generates a clearly labelled PROVISIONAL FILAC summary from currently
   * completed, validated Phase 3.3 segment checkpoints. Never writes to
   * `summaryRepository` or `phase34FilacSummaries`, and returns `null` when
   * insufficient validated evidence is available.
   */
  async generateProvisionalFilacSummary(params: {
    documentId: string;
    userId: string;
    providerName?: AIProviderName;
    providerAdapter?: AIProviderAdapter;
    maxValidationRetries?: number;
    allowLlmSynthesis?: boolean;
  }): Promise<FilacSummaryPayload | null> {
    const startedAt = Date.now();
    const doc = await this.deps.documentRepository.findByIdForUser(
      params.documentId,
      params.userId
    );
    if (!doc) {
      throw new FilacGenerationError(
        "Document not found.",
        "DOCUMENT_NOT_FOUND",
        404
      );
    }

    const allChunks = this.deps.chunkRepository.listAllByDocumentForUser
      ? await this.deps.chunkRepository.listAllByDocumentForUser(
          doc.id,
          params.userId
        )
      : await this.deps.chunkRepository.listByDocumentForUser(
          doc.id,
          params.userId,
          5000
        );

    const anchorChunk = allChunks[0];
    const meta = toRecord(anchorChunk?.metadata);
    const jobState = toRecord(meta.phase33JobState);
    const structure = meta.structureCandidates as
      | LegalStructureCandidates
      | undefined;

    const completedSegments: SegmentAnalysisRecord[] = [];
    for (const chunk of allChunks) {
      const seg = toRecord(chunk.metadata).phase33Segment as
        | SegmentAnalysisRecord
        | undefined;
      if (seg && seg.status === "COMPLETED") {
        completedSegments.push(seg);
      }
    }

    const totalFindings = completedSegments.reduce(
      (sum, s) => sum + (Array.isArray(s.findings) ? s.findings.length : 0),
      0
    );
    if (completedSegments.length === 0 || totalFindings === 0) {
      return null;
    }

    const totalSegments =
      typeof jobState.totalSegments === "number" && jobState.totalSegments > 0
        ? jobState.totalSegments
        : completedSegments.length;
    const failedSegments =
      typeof jobState.failedSegments === "number"
        ? jobState.failedSegments
        : 0;
    const coverageRatio = Math.min(
      1,
      Math.max(0, completedSegments.length / Math.max(1, totalSegments))
    );

    const provisionalConsolidated = consolidateLegalFindings({
      documentId: doc.id,
      segmentResults: completedSegments,
    });

    const resolvedProvider = params.providerName ?? AI_CONFIG.defaultProvider;
    const useLlmSynthesis = Boolean(params.allowLlmSynthesis);
    const provider = useLlmSynthesis
      ? params.providerAdapter ?? getAIProvider(resolvedProvider)
      : null;
    const totalPageCount = doc.pageCount ?? 1;
    const maxRetries = Math.max(0, Math.min(params.maxValidationRetries ?? 1, 2));

    let totalTokensIn = 0;
    let totalTokensOut = 0;
    let modelCalls = 0;
    let retryCount = 0;
    let usedModelName: string = getDefaultChatModel(resolvedProvider);
    let usedProvider: string = provider?.name ?? resolvedProvider;

    const sectionKeys: FilacSectionKey[] = [
      "FACTS",
      "ISSUES",
      "LAW",
      "APPLICATION",
      "CONCLUSION",
    ];
    const generatedSections: Partial<Record<FilacSectionKey, FilacSection>> = {};

    for (const sectionKey of sectionKeys) {
      const relevantCategories = new Set(SECTION_CATEGORY_MAP[sectionKey]);
      const sectionFindings = provisionalConsolidated.findings.filter((f) =>
        relevantCategories.has(f.category)
      );

      if (sectionFindings.length === 0) {
        generatedSections[sectionKey] = {
          key: sectionKey,
          title: sectionKey.charAt(0) + sectionKey.slice(1).toLowerCase(),
          summaryText:
            "Additional source review is still in progress for this section.",
          claims: [],
          validationStatus: "NOT_AVAILABLE_IN_SOURCE",
          missingEvidenceNotes: [
            "Additional source review is in progress.",
          ],
        };
        continue;
      }

      if (!useLlmSynthesis || !provider) {
        // Zero-Groq-call deterministic provisional section derived directly from
        // validated Phase 3.3 findings without inventing facts or spending quota.
        const deterministicClaims = sectionFindings.slice(0, 20).map((f, idx) => ({
          claimId: `prov-${sectionKey.toLowerCase()}-${idx + 1}`,
          statement: f.statement,
          category: f.category,
          attribution: f.attribution,
          confidence: f.confidence,
          validationStatus: "PARTIALLY_VERIFIED" as const,
          evidenceReferences: f.sourceLocations.map((loc) => ({
            findingId: f.findingId,
            documentId: doc.id,
            segmentId: loc.sourceSegmentId ?? null,
            pageNumber: loc.pageNumber,
            paragraphNumber: loc.paragraphNumber,
            sourcePassage: loc.supportingPassage,
            attribution: f.attribution,
            verificationStatus: f.verificationStatus,
          })),
        }));
        const summaryLines = sectionFindings
          .slice(0, 8)
          .map((f) => {
            const p = f.sourceLocations[0]?.pageNumber;
            return `${f.statement}${p ? ` (p.${p})` : ""}`;
          })
          .join(" ");
        generatedSections[sectionKey] = {
          key: sectionKey,
          title: sectionKey.charAt(0) + sectionKey.slice(1).toLowerCase(),
          summaryText: summaryLines,
          claims: deterministicClaims,
          validationStatus: "PARTIALLY_VERIFIED",
          missingEvidenceNotes: [],
        };
        continue;
      }

      let sectionResult: FilacSection | null = null;
      let lastValidationReasons: string[] = [];
      let escalationIdx = 0;
      let validationAttempt = 0;

      while (validationAttempt <= maxRetries) {
        const correction =
          validationAttempt > 0 && lastValidationReasons.length > 0
            ? `\n\nPREVIOUS ATTEMPT FAILED VALIDATION:\n- ${lastValidationReasons.join("\n- ")}`
            : "";
        const currentMaxOutputTokens =
          FILAC_OUTPUT_TOKEN_ESCALATION_LADDER[escalationIdx]!;

        let llmRes;
        try {
          llmRes = await provider.generateStructured({
            systemPrompt: FILAC_SECTION_SYSTEM_PROMPT,
            userPrompt:
              buildSectionPrompt({
                sectionKey,
                findings: sectionFindings,
                consolidated: provisionalConsolidated,
              }) + correction,
            schema: FilacSectionLlmWireSchema,
            options: {
              maxOutputTokens: currentMaxOutputTokens,
              reasoningEffort: AI_CONFIG.groq.sectionAnalysisReasoningEffort,
              telemetry: {
                userId: params.userId,
                documentId: doc.id,
                processingStage: FILAC_STAGE_MAP[sectionKey],
              },
            },
          });
        } catch (err) {
          if (
            isLengthTruncationError(err) &&
            escalationIdx + 1 < FILAC_OUTPUT_TOKEN_ESCALATION_LADDER.length
          ) {
            escalationIdx += 1;
            retryCount += 1;
            continue;
          }
          throw err;
        }

        modelCalls += 1;
        totalTokensIn += llmRes.usage.tokensIn;
        totalTokensOut += llmRes.usage.tokensOut;
        usedModelName = llmRes.modelName;
        usedProvider = llmRes.provider;

        const strictFilac = FilacSectionLlmOutputSchema.safeParse(llmRes.data);
        if (!strictFilac.success) {
          lastValidationReasons = strictFilac.error.issues.map(
            (iss) => `${iss.path.join(".")}: ${iss.message}`
          );
          if (validationAttempt < maxRetries) retryCount += 1;
          validationAttempt += 1;
          continue;
        }

        const validated = validateAndGroundFilacSection({
          sectionKey,
          llmOutput: strictFilac.data,
          consolidated: provisionalConsolidated,
          totalPageCount,
        });

        if (validated.valid) {
          sectionResult = validated.section;
          break;
        }

        lastValidationReasons = validated.reasons;
        if (validationAttempt < maxRetries) retryCount += 1;
        validationAttempt += 1;
      }

      if (!sectionResult) {
        throw new FilacGenerationError(
          `Provisional FILAC section ${sectionKey} failed validation: ${lastValidationReasons.join("; ")}`,
          "FILAC_VALIDATION_FAILED",
          422
        );
      }

      generatedSections[sectionKey] = sectionResult;
    }

    const facts = generatedSections.FACTS!;
    const issues = generatedSections.ISSUES!;
    const law = generatedSections.LAW!;
    const application = generatedSections.APPLICATION!;
    const conclusion = generatedSections.CONCLUSION!;

    const consistency = validateFilacCrossSectionConsistency({
      facts,
      issues,
      law,
      application,
      conclusion,
      consolidated: provisionalConsolidated,
    });

    const incompleteDisclosure = `PROVISIONAL SUMMARY: Based on ${completedSegments.length} of ${totalSegments} analyzed segments (${Math.round(coverageRatio * 100)}% coverage${failedSegments > 0 ? `, ${failedSegments} failed` : ""}). Remaining segments may contain additional material facts, law, or holdings.`;

    const payload: FilacSummaryPayload = {
      summaryId: `provisional-${doc.id}`,
      jobId:
        typeof jobState.jobId === "string"
          ? jobState.jobId
          : `provisional-${doc.id}`,
      version: 1,
      schemaVersion: FILAC_SUMMARY_VERSION,
      status: "PROVISIONAL",
      isProvisional: true,
      coverage: {
        completedSegments: completedSegments.length,
        totalSegments,
        failedSegments,
        coverageRatio,
        incompleteDisclosure,
      },
      caseMetadata: buildCaseMetadata({
        documentId: doc.id,
        fileName: doc.fileName,
        version: 1,
        structure,
      }),
      facts,
      issues,
      law,
      application,
      conclusion,
      overallValidationStatus: consistency.overallValidationStatus,
      unresolvedContradictions: provisionalConsolidated.conflicts.map(
        (c) => c.description
      ),
      generationMetrics: {
        modelName: usedModelName,
        provider: usedProvider,
        modelCalls,
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
        durationMs: Date.now() - startedAt,
        retryCount,
      },
    };

    if (anchorChunk) {
      if (this.deps.chunkRepository.mergeChunkMetadataKeyForUser) {
        await this.deps.chunkRepository.mergeChunkMetadataKeyForUser({
          chunkId: anchorChunk.id,
          userId: params.userId,
          key: "phase34ProvisionalFilac",
          value: payload,
        });
      } else if (this.deps.chunkRepository.updateChunkMetadataForUser) {
        await this.deps.chunkRepository.updateChunkMetadataForUser({
          chunkId: anchorChunk.id,
          userId: params.userId,
          metadata: {
            ...meta,
            phase34ProvisionalFilac: payload,
          },
        });
      }
    }

    return payload;
  }
}
