import { AI_CONFIG } from "@/lib/ai/config/ai-config";
import {
  DEFAULT_MAX_SECTION_REQUEST_INPUT_TOKENS,
  type AnalysisSegment,
} from "@/lib/ai/analysis/legal-segmenter";
import { countLegalTokens } from "@/lib/ai/analysis/tokenizer";
import { getAIProvider } from "@/lib/ai/providers/registry";
import {
  SectionAnalysisOutputSchema,
  SectionAnalysisWireSchema,
  type SectionAnalysisOutput,
  type SectionFinding,
} from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type { ProcessingStage } from "@/lib/ai/telemetry/groq-usage-tracker";
import type { AIProviderAdapter, AIProviderName } from "@/lib/ai/types";
import { AIProviderError } from "@/lib/ai/utils/provider-error";

export class SectionValidationError extends Error {
  public readonly code = "SECTION_VALIDATION_FAILED";
  public readonly reasons: string[];

  constructor(message: string, reasons: string[]) {
    super(message);
    this.name = "SectionValidationError";
    this.reasons = reasons;
  }
}

export interface ProvenanceValidationResult {
  valid: boolean;
  reasons: string[];
}

export type SegmentExecutionState =
  | "PENDING"
  | "QUEUED"
  | "PROCESSING"
  | "COMPLETED"
  | "RETRY_WAITING"
  | "FAILED"
  | "SKIPPED";

export const SEGMENT_CHECKPOINT_VERSION = "3.4.0";

export interface SegmentAnalysisRecord {
  segmentId: string;
  segmentOrder: number;
  anchorChunkIndex: number;
  documentId?: string;
  jobId?: string;
  status: "COMPLETED" | "FAILED";
  attemptNumber?: number;
  startedAt?: string;
  completedAt?: string;
  findings: SectionFinding[];
  unresolvedQuestions: string[];
  segmentSummary: string;
  provider: string;
  modelName: string;
  tokensIn: number;
  tokensOut: number;
  retryCount: number;
  durationMs: number;
  errorMessage?: string;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  retryable?: boolean;
  checkpointVersion?: string;
  segmentationVersion?: string;
  maxSegmentTokens?: number;
  overlapTokens?: number;
  contentHash?: string;
  fingerprint?: string;
}

const SECTION_ANALYSIS_SYSTEM_PROMPT = `You are a meticulous legal analyst extracting structured intermediate findings from one segment of a court judgment.

CRITICAL RULES:
1. Extract ONLY what is explicitly supported by [CURRENT SEGMENT]. Do NOT cite [PRIOR CONTEXT].
2. Distinguish strictly between:
   - PARTY_ALLEGATION: claims or allegations made by a party
   - COUNSEL_ARGUMENT: legal submissions made by counsel
   - COURT_OBSERVATION: remarks or observations by the court
   - JUDICIAL_FINDING: conclusions/findings actually reached by the court
   - PROCEDURAL_RECORD: procedural history, filing dates, orders
3. NEVER label a PARTY_ALLEGATION or COUNSEL_ARGUMENT with category JUDICIAL_FINDINGS.
4. Every finding MUST cite a valid pageNumber present in the segment, and paragraphNumber ONLY if explicitly shown in the segment (otherwise null).
5. Include a short verbatim supportingPassage from the segment.
6. NEVER invent statutes, case citations, judges, page numbers, or paragraph numbers.`;

export const SECTION_ANALYSIS_MAX_OUTPUT_TOKENS =
  AI_CONFIG.groq.sectionAnalysisMaxOutputTokens;
export const SECTION_ANALYSIS_SCHEMA_OVERHEAD_TOKENS = 450;

export function estimateSectionAnalysisTokenBudget(params: {
  userPrompt: string;
  systemPrompt?: string;
  maxOutputTokens?: number;
}): {
  systemTokens: number;
  userTokens: number;
  schemaOverheadTokens: number;
  estimatedInputTokens: number;
  reservedOutputTokens: number;
  estimatedTotalTokens: number;
} {
  const systemTokens = countLegalTokens(
    params.systemPrompt ?? SECTION_ANALYSIS_SYSTEM_PROMPT
  );
  const userTokens = countLegalTokens(params.userPrompt);
  const schemaOverheadTokens = SECTION_ANALYSIS_SCHEMA_OVERHEAD_TOKENS;
  const estimatedInputTokens =
    systemTokens + userTokens + schemaOverheadTokens;
  const reservedOutputTokens =
    params.maxOutputTokens ?? SECTION_ANALYSIS_MAX_OUTPUT_TOKENS;
  return {
    systemTokens,
    userTokens,
    schemaOverheadTokens,
    estimatedInputTokens,
    reservedOutputTokens,
    estimatedTotalTokens: estimatedInputTokens + reservedOutputTokens,
  };
}
export function buildSectionAnalysisUserPrompt(segment: AnalysisSegment): string {
  const allowedPages = segment.pageNumbers.join(", ");
  const allowedParas =
    segment.paragraphNumbers.length > 0
      ? segment.paragraphNumbers.join(", ")
      : "none explicitly numbered (use null)";

  return [
    `Segment ID: ${segment.segmentId}`,
    `Allowed pageNumber values: [${allowedPages}]`,
    `Allowed paragraphNumber values: [${allowedParas}]`,
    ``,
    `Analyze the following judgment segment and return structured JSON matching the schema:`,
    ``,
    segment.content,
  ].join("\n");
}

/**
 * Validates that every extracted finding obeys strict source provenance and
 * party-vs-court attribution rules.
 */
export function validateSectionFindingsProvenance(
  output: SectionAnalysisOutput,
  segment: AnalysisSegment,
  totalPageCount: number
): ProvenanceValidationResult {
  const reasons: string[] = [];
  const allowedPages = new Set(segment.pageNumbers);
  const allowedParagraphs = new Set(segment.paragraphNumbers);

  for (let i = 0; i < output.findings.length; i += 1) {
    const f = output.findings[i];

    if (f.pageNumber < 1 || f.pageNumber > totalPageCount || !allowedPages.has(f.pageNumber)) {
      reasons.push(
        `Finding[${i}] (${f.findingId}) cites invalid pageNumber=${f.pageNumber}; allowed=[${segment.pageNumbers.join(",")}]`
      );
    }

    if (f.paragraphNumber !== null) {
      if (allowedParagraphs.size === 0 || !allowedParagraphs.has(f.paragraphNumber)) {
        reasons.push(
          `Finding[${i}] (${f.findingId}) cites unverified paragraphNumber=${f.paragraphNumber}`
        );
      }
    }

    if (
      (f.attribution === "PARTY_ALLEGATION" || f.attribution === "COUNSEL_ARGUMENT") &&
      f.category === "JUDICIAL_FINDINGS"
    ) {
      reasons.push(
        `Finding[${i}] (${f.findingId}) mislabels ${f.attribution} as JUDICIAL_FINDINGS`
      );
    }

    if (!f.supportingPassage || f.supportingPassage.trim().length < 3) {
      reasons.push(`Finding[${i}] (${f.findingId}) is missing supportingPassage`);
    }
  }

  return {
    valid: reasons.length === 0,
    reasons,
  };
}

/**
 * Analyses a single legal segment via the configured AI provider with strict
 * schema and provenance validation plus bounded formatting retries.
 */
export async function analyzeLegalSegment(params: {
  segment: AnalysisSegment;
  totalPageCount: number;
  providerName?: AIProviderName;
  providerAdapter?: AIProviderAdapter;
  maxValidationRetries?: number;
  signal?: AbortSignal;
  userId?: string;
  documentId?: string;
  processingStage?: ProcessingStage;
}): Promise<SegmentAnalysisRecord> {
  const startedAt = Date.now();
  const provider =
    params.providerAdapter ??
    getAIProvider(params.providerName ?? AI_CONFIG.defaultProvider);
  const maxRetries = Math.max(0, Math.min(params.maxValidationRetries ?? 1, 2));

  let totalTokensIn = 0;
  let totalTokensOut = 0;
  let retryCount = 0;
  let lastReasons: string[] = [];

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (params.signal?.aborted) {
      throw new Error("Section analysis cancelled.");
    }

    const correctionNote =
      attempt > 0 && lastReasons.length > 0
        ? `\n\nPREVIOUS OUTPUT FAILED VALIDATION. Fix these exact issues:\n- ${lastReasons.join("\n- ")}`
        : "";

    const userPrompt = buildSectionAnalysisUserPrompt(params.segment) + correctionNote;
    const budget = estimateSectionAnalysisTokenBudget({ userPrompt });
    if (budget.estimatedInputTokens > DEFAULT_MAX_SECTION_REQUEST_INPUT_TOKENS) {
      throw new SectionValidationError(
        `Segment ${params.segment.segmentId} exceeds safe input token budget (${budget.estimatedInputTokens} > ${DEFAULT_MAX_SECTION_REQUEST_INPUT_TOKENS}).`,
        [
          `Estimated input tokens (${budget.estimatedInputTokens}) exceeded limit (${DEFAULT_MAX_SECTION_REQUEST_INPUT_TOKENS}).`,
        ]
      );
    }

    let result;
    try {
      result = await provider.generateStructured({
        systemPrompt: SECTION_ANALYSIS_SYSTEM_PROMPT,
        userPrompt,
        schema: SectionAnalysisWireSchema,
        options: {
          maxOutputTokens: SECTION_ANALYSIS_MAX_OUTPUT_TOKENS,
          reasoningEffort: AI_CONFIG.groq.sectionAnalysisReasoningEffort,
          telemetry: {
            userId: params.userId ?? null,
            documentId: params.documentId ?? null,
            processingStage: params.processingStage ?? "hierarchical_analysis",
          },
        },
      });
    } catch (err) {
      if (
        err instanceof AIProviderError &&
        err.statusCode === 400 &&
        attempt < maxRetries &&
        /json_validate_failed|failed_generation|max[_ ]completion[_ ]tokens|max completion tokens/i.test(
          err.message
        )
      ) {
        lastReasons = [
          "Previous response failed strict JSON schema validation or hit max_completion_tokens. Return at most 10 concise key findings with short verbatim supportingPassage excerpts and strictly valid enum values so the JSON completes cleanly.",
        ];
        retryCount += 1;
        continue;
      }
      throw err;
    }

    totalTokensIn += result.usage.tokensIn;
    totalTokensOut += result.usage.tokensOut;

    const rawData = result.data as {
      findings?: Array<Record<string, unknown>>;
      unresolvedQuestions?: unknown;
      segmentSummary?: unknown;
    };
    const coercedData = {
      ...rawData,
      findings: Array.isArray(rawData?.findings)
        ? rawData.findings.map((f) => ({
            ...f,
            paragraphNumber:
              typeof f.paragraphNumber === "number" && f.paragraphNumber > 0
                ? f.paragraphNumber
                : null,
            sectionHeading:
              typeof f.sectionHeading === "string" &&
              f.sectionHeading.trim().length > 0
                ? f.sectionHeading.trim()
                : null,
          }))
        : [],
    };

    const strictParsed = SectionAnalysisOutputSchema.safeParse(coercedData);
    if (!strictParsed.success) {
      lastReasons = strictParsed.error.issues.map(
        (iss) => `${iss.path.join(".")}: ${iss.message}`
      );
      if (attempt < maxRetries) retryCount += 1;
      continue;
    }

    const allowedParas = new Set(params.segment.paragraphNumbers);
    const normalizedFindings = strictParsed.data.findings.map((f, idx) => ({
      ...f,
      findingId: f.findingId || `${params.segment.segmentId}:f:${idx}`,
      sourceSegmentId: params.segment.segmentId,
      // Never fabricate unverified paragraph numbers; coerce to null if absent from source segment
      paragraphNumber:
        f.paragraphNumber !== null && allowedParas.has(f.paragraphNumber)
          ? f.paragraphNumber
          : null,
    }));

    const provenance = validateSectionFindingsProvenance(
      { ...strictParsed.data, findings: normalizedFindings },
      params.segment,
      params.totalPageCount
    );

    if (provenance.valid) {
      return {
        segmentId: params.segment.segmentId,
        segmentOrder: params.segment.segmentOrder,
        anchorChunkIndex: params.segment.anchorChunkIndex,
        status: "COMPLETED",
        findings: normalizedFindings,
        unresolvedQuestions: strictParsed.data.unresolvedQuestions,
        segmentSummary: strictParsed.data.segmentSummary,
        provider: result.provider,
        modelName: result.modelName,
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
        retryCount,
        durationMs: Date.now() - startedAt,
        segmentationVersion: params.segment.segmentationVersion,
        maxSegmentTokens: params.segment.maxSegmentTokens,
        overlapTokens: params.segment.overlapTokens,
        contentHash: params.segment.contentHash,
        fingerprint: params.segment.fingerprint,
      };
    }

    lastReasons = provenance.reasons;
    if (attempt < maxRetries) {
      retryCount += 1;
    }
  }

  throw new SectionValidationError(
    `Section analysis failed provenance validation after ${retryCount + 1} attempt(s).`,
    lastReasons
  );
}
