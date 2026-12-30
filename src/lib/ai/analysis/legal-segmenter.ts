import crypto from "crypto";
import { countLegalTokens } from "@/lib/ai/analysis/tokenizer";

export const SEGMENTATION_VERSION = "2026-12-29.v2";

const envMaxSegmentTokens = Number(process.env.MAX_ANALYSIS_SEGMENT_TOKENS);
export const DEFAULT_MAX_SEGMENT_TOKENS =
  Number.isFinite(envMaxSegmentTokens) && envMaxSegmentTokens >= 400
    ? envMaxSegmentTokens
    : 2800;
export const DEFAULT_SEGMENT_OVERLAP_TOKENS = 150;
export const DEFAULT_SECTION_PROMPT_OVERHEAD_TOKENS = 700;
export const DEFAULT_MAX_SECTION_REQUEST_INPUT_TOKENS = 4800;

export interface ProvenanceUnitInput {
  chunkIndex: number;
  pageNumber: number;
  paragraphNumber: number | null;
  sectionHeading: string | null;
  normalizedText: string;
}

export interface SegmentSourceReference {
  pageNumber: number;
  paragraphNumber: number | null;
  sectionHeading: string | null;
}

export interface AnalysisSegment {
  segmentId: string;
  segmentOrder: number;
  documentId: string;
  anchorChunkIndex: number;
  unitIndices: number[];
  pageNumbers: number[];
  paragraphNumbers: number[];
  sectionHeadings: string[];
  sourceReferences: SegmentSourceReference[];
  overlapContext: string;
  content: string;
  tokenCount: number;
  segmentationVersion: string;
  maxSegmentTokens: number;
  overlapTokens: number;
  contentHash: string;
  fingerprint: string;
}

export function computeSegmentFingerprint(params: {
  documentId: string;
  segmentOrder: number;
  contentHash: string;
  segmentationVersion: string;
  maxSegmentTokens: number;
  overlapTokens: number;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        documentId: params.documentId,
        segmentOrder: params.segmentOrder,
        contentHash: params.contentHash,
        segmentationVersion: params.segmentationVersion,
        maxSegmentTokens: params.maxSegmentTokens,
        overlapTokens: params.overlapTokens,
      })
    )
    .digest("hex");
}

export interface SegmentationOptions {
  maxSegmentTokens?: number;
  overlapTokens?: number;
}

function splitLongUnitByWords(
  unit: ProvenanceUnitInput,
  maxTokens: number
): ProvenanceUnitInput[] {
  const words = unit.normalizedText.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return [unit];

  const parts: ProvenanceUnitInput[] = [];
  let current: string[] = [];
  for (const word of words) {
    const candidate = current.length > 0 ? `${current.join(" ")} ${word}` : word;
    if (current.length > 0 && countLegalTokens(candidate) > maxTokens) {
      parts.push({ ...unit, normalizedText: current.join(" ") });
      current = [word];
    } else {
      current.push(word);
    }
  }
  if (current.length > 0) {
    parts.push({ ...unit, normalizedText: current.join(" ") });
  }
  return parts;
}

function splitLongUnitAtSentences(
  unit: ProvenanceUnitInput,
  maxTokens: number
): ProvenanceUnitInput[] {
  if (countLegalTokens(unit.normalizedText) <= maxTokens) {
    return [unit];
  }

  const sentences = unit.normalizedText
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (sentences.length <= 1) {
    return splitLongUnitByWords(unit, maxTokens);
  }

  const parts: ProvenanceUnitInput[] = [];
  let current: string[] = [];
  let currentTokens = 0;

  for (const sentence of sentences) {
    const sTokens = countLegalTokens(sentence);
    if (sTokens > maxTokens) {
      if (current.length > 0) {
        parts.push({ ...unit, normalizedText: current.join(" ") });
        current = [];
        currentTokens = 0;
      }
      parts.push(...splitLongUnitByWords({ ...unit, normalizedText: sentence }, maxTokens));
      continue;
    }
    if (current.length > 0 && currentTokens + sTokens > maxTokens) {
      parts.push({
        ...unit,
        normalizedText: current.join(" "),
      });
      current = [sentence];
      currentTokens = sTokens;
    } else {
      current.push(sentence);
      currentTokens += sTokens;
    }
  }

  if (current.length > 0) {
    parts.push({
      ...unit,
      normalizedText: current.join(" "),
    });
  }

  return parts;
}

function buildOverlapContext(
  units: ProvenanceUnitInput[],
  overlapTokens: number
): string {
  if (overlapTokens <= 0 || units.length === 0) return "";
  const selected: string[] = [];
  let used = 0;

  for (let i = units.length - 1; i >= 0; i -= 1) {
    const u = units[i];
    const t = countLegalTokens(u.normalizedText);
    if (selected.length > 0 && used + t > overlapTokens) break;
    if (t > overlapTokens) {
      // Keep only the trailing words up to overlapTokens so overlap never blows the budget
      const words = u.normalizedText.split(/\s+/).filter(Boolean);
      const tail: string[] = [];
      for (let w = words.length - 1; w >= 0; w -= 1) {
        const candidate = [words[w], ...tail].join(" ");
        if (tail.length > 0 && countLegalTokens(candidate) > overlapTokens) break;
        tail.unshift(words[w]);
      }
      selected.unshift(`[Page ${u.pageNumber}] ${tail.join(" ")}`);
      break;
    }
    selected.unshift(`[Page ${u.pageNumber}] ${u.normalizedText}`);
    used += t;
    if (used >= overlapTokens) break;
  }

  return selected.join("\n");
}

function formatUnitForPrompt(unit: ProvenanceUnitInput): string {
  const paraTag =
    unit.paragraphNumber !== null ? ` | Para ${unit.paragraphNumber}` : "";
  const headingTag = unit.sectionHeading ? ` | ${unit.sectionHeading}` : "";
  return `[Page ${unit.pageNumber}${paraTag}${headingTag}]\n${unit.normalizedText}`;
}

/**
 * Segments Phase 3.2 provenance units into token-bounded, legal-aware
 * analysis units preserving page boundaries, paragraph boundaries, headings,
 * chronology, and limited contextual overlap.
 */
export function segmentProvenanceUnits(params: {
  documentId: string;
  units: ProvenanceUnitInput[];
  options?: SegmentationOptions;
}): AnalysisSegment[] {
  const maxTokens = Math.max(400, params.options?.maxSegmentTokens ?? DEFAULT_MAX_SEGMENT_TOKENS);
  const overlapTokens = Math.max(
    0,
    Math.min(params.options?.overlapTokens ?? DEFAULT_SEGMENT_OVERLAP_TOKENS, Math.floor(maxTokens * 0.25))
  );

  const nonEmptyUnits = params.units
    .filter((u) => u.normalizedText.trim().length > 0)
    .flatMap((u) => splitLongUnitAtSentences(u, maxTokens));

  if (nonEmptyUnits.length === 0) return [];

  const segments: AnalysisSegment[] = [];
  let currentUnits: ProvenanceUnitInput[] = [];
  let currentTokens = 0;
  let prevSegmentUnits: ProvenanceUnitInput[] = [];

  const flushSegment = () => {
    if (currentUnits.length === 0) return;

    const segmentOrder = segments.length;
    const overlapContext = buildOverlapContext(prevSegmentUnits, overlapTokens);
    const body = currentUnits.map(formatUnitForPrompt).join("\n\n");
    const fullContent = overlapContext
      ? `[PRIOR CONTEXT — DO NOT CITE AS NEW SOURCE]\n${overlapContext}\n\n[CURRENT SEGMENT]\n${body}`
      : body;

    const pageNumbers = Array.from(
      new Set(currentUnits.map((u) => u.pageNumber))
    ).sort((a, b) => a - b);
    const paragraphNumbers = Array.from(
      new Set(
        currentUnits
          .map((u) => u.paragraphNumber)
          .filter((p): p is number => p !== null)
      )
    ).sort((a, b) => a - b);
    const sectionHeadings = Array.from(
      new Set(
        currentUnits
          .map((u) => u.sectionHeading)
          .filter((h): h is string => Boolean(h))
      )
    );

    const contentHash = crypto
      .createHash("sha256")
      .update(fullContent)
      .digest("hex");
    const fingerprint = computeSegmentFingerprint({
      documentId: params.documentId,
      segmentOrder,
      contentHash,
      segmentationVersion: SEGMENTATION_VERSION,
      maxSegmentTokens: maxTokens,
      overlapTokens,
    });

    segments.push({
      segmentId: `${params.documentId}:seg:${segmentOrder}`,
      segmentOrder,
      documentId: params.documentId,
      anchorChunkIndex: currentUnits[0].chunkIndex,
      unitIndices: Array.from(new Set(currentUnits.map((u) => u.chunkIndex))),
      pageNumbers,
      paragraphNumbers,
      sectionHeadings,
      sourceReferences: currentUnits.map((u) => ({
        pageNumber: u.pageNumber,
        paragraphNumber: u.paragraphNumber,
        sectionHeading: u.sectionHeading,
      })),
      overlapContext,
      content: fullContent,
      tokenCount: countLegalTokens(fullContent),
      segmentationVersion: SEGMENTATION_VERSION,
      maxSegmentTokens: maxTokens,
      overlapTokens,
      contentHash,
      fingerprint,
    });

    prevSegmentUnits = currentUnits;
    currentUnits = [];
    currentTokens = 0;
  };

  for (const unit of nonEmptyUnits) {
    const formatted = formatUnitForPrompt(unit);
    const unitTokens = countLegalTokens(formatted);

    if (currentUnits.length > 0 && currentTokens + unitTokens > maxTokens) {
      flushSegment();
    }

    currentUnits.push(unit);
    currentTokens += unitTokens;
  }

  flushSegment();
  return segments;
}
