import type { SegmentAnalysisRecord } from "@/lib/ai/analysis/section-analyzer";
import type {
  ConsolidatedAnalysisResult,
  ConsolidatedFinding,
  FindingConflict,
  MissingEvidenceItem,
  SectionFinding,
  SourceLocation,
} from "@/lib/ai/schemas/hierarchical-analysis.schema";

export const CONSOLIDATION_VERSION = "3.3.0";
const DUPLICATE_JACCARD_THRESHOLD = 0.88;

const STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "in", "on", "at", "by", "for", "with", "and",
  "or", "is", "was", "were", "are", "that", "this", "it", "as", "be", "from",
  "under", "court", "held", "stated", "submitted", "argued",
]);

function tokenizeForSimilarity(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9§.\- ]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function hasNegationCue(text: string): boolean {
  return /\b(?:not|never|no|denied|rejected|failed|without|contrary|disputed|unproved|invalid)\b/i.test(
    text
  );
}

function extractLegalRefs(text: string): string[] {
  const matches = text.match(
    /\b(?:Section|Sec\.|Article|Art\.)\s+\d+[A-Za-z0-9()\-]*|\b[A-Z][A-Za-z.]+\s+v\.\s+[A-Z][A-Za-z.]+/g
  );
  return matches ? Array.from(new Set(matches)) : [];
}

function toSourceLocation(f: SectionFinding): SourceLocation {
  return {
    pageNumber: f.pageNumber,
    paragraphNumber: f.paragraphNumber,
    sectionHeading: f.sectionHeading,
    sourceSegmentId: f.sourceSegmentId,
    supportingPassage: f.supportingPassage,
  };
}

/**
 * Consolidates validated intermediate findings across all segments:
 * - Preserves chronological order (page, paragraph, segment)
 * - Merges only near-exact duplicates within same (category, attribution)
 *   while preserving distinct legal events
 * - Links related findings across pages
 * - Flags contradictions without inventing resolutions
 * - Surfaces missing-evidence and unresolved questions
 */
export function consolidateLegalFindings(params: {
  documentId: string;
  segmentResults: SegmentAnalysisRecord[];
}): ConsolidatedAnalysisResult {
  const completedSegments = [...params.segmentResults]
    .filter((s) => s.status === "COMPLETED")
    .sort((a, b) => a.segmentOrder - b.segmentOrder);

  const orderedRaw: Array<{
    finding: SectionFinding;
    segmentOrder: number;
    idx: number;
  }> = [];

  for (const seg of completedSegments) {
    seg.findings.forEach((finding, idx) => {
      orderedRaw.push({ finding, segmentOrder: seg.segmentOrder, idx });
    });
  }

  orderedRaw.sort((a, b) => {
    if (a.finding.pageNumber !== b.finding.pageNumber) {
      return a.finding.pageNumber - b.finding.pageNumber;
    }
    const pa = a.finding.paragraphNumber ?? 0;
    const pb = b.finding.paragraphNumber ?? 0;
    if (pa !== pb) return pa - pb;
    if (a.segmentOrder !== b.segmentOrder) return a.segmentOrder - b.segmentOrder;
    return a.idx - b.idx;
  });

  const consolidated: ConsolidatedFinding[] = [];
  const tokenCache = new Map<string, Set<string>>();
  const refCache = new Map<string, string[]>();
  let duplicateMergedCount = 0;

  for (const item of orderedRaw) {
    const f = item.finding;
    const tokens = tokenizeForSimilarity(f.statement);

    let duplicateTarget: ConsolidatedFinding | null = null;
    for (const existing of consolidated) {
      if (
        existing.category !== f.category ||
        existing.attribution !== f.attribution
      ) {
        continue;
      }
      const existingTokens = tokenCache.get(existing.findingId)!;
      if (jaccardSimilarity(tokens, existingTokens) >= DUPLICATE_JACCARD_THRESHOLD) {
        duplicateTarget = existing;
        break;
      }
    }

    if (duplicateTarget) {
      duplicateMergedCount += 1;
      duplicateTarget.mergedFromCount += 1;
      const loc = toSourceLocation(f);
      const alreadyHasLoc = duplicateTarget.sourceLocations.some(
        (l) =>
          l.pageNumber === loc.pageNumber &&
          l.paragraphNumber === loc.paragraphNumber &&
          l.sourceSegmentId === loc.sourceSegmentId
      );
      if (!alreadyHasLoc) {
        duplicateTarget.sourceLocations.push(loc);
      }
      continue;
    }

    const findingId = `cf-${consolidated.length + 1}`;
    tokenCache.set(findingId, tokens);
    refCache.set(
      findingId,
      extractLegalRefs(`${f.statement} ${f.supportingPassage}`)
    );

    consolidated.push({
      findingId,
      category: f.category,
      attribution: f.attribution,
      statement: f.statement,
      confidence: f.confidence,
      verificationStatus: f.verificationStatus,
      chronologyOrder: consolidated.length,
      sourceLocations: [toSourceLocation(f)],
      relatedFindingIds: [],
      mergedFromCount: 1,
    });
  }

  // Associate related findings sharing statutory/case refs or strong topical overlap
  for (let i = 0; i < consolidated.length; i += 1) {
    for (let j = i + 1; j < consolidated.length; j += 1) {
      const a = consolidated[i];
      const b = consolidated[j];
      const refsA = refCache.get(a.findingId) ?? [];
      const refsB = refCache.get(b.findingId) ?? [];
      const sharedRef = refsA.some((r) => refsB.includes(r));
      const sim = jaccardSimilarity(
        tokenCache.get(a.findingId)!,
        tokenCache.get(b.findingId)!
      );

      if (sharedRef || sim >= 0.35) {
        a.relatedFindingIds.push(b.findingId);
        b.relatedFindingIds.push(a.findingId);
      }
    }
  }

  // Detect unresolved conflicts (retaining both passages, never inventing resolution)
  const conflicts: FindingConflict[] = [];
  for (let i = 0; i < consolidated.length; i += 1) {
    for (let j = i + 1; j < consolidated.length; j += 1) {
      const a = consolidated[i];
      const b = consolidated[j];
      const sim = jaccardSimilarity(
        tokenCache.get(a.findingId)!,
        tokenCache.get(b.findingId)!
      );
      if (sim < 0.35) continue;

      const negA = hasNegationCue(a.statement);
      const negB = hasNegationCue(b.statement);
      if (negA !== negB) {
        conflicts.push({
          conflictId: `conflict-${conflicts.length + 1}`,
          topic: a.sourceLocations[0]?.sectionHeading ?? a.category,
          description: `Conflicting statements between ${a.attribution} (Page ${a.sourceLocations[0]?.pageNumber}) and ${b.attribution} (Page ${b.sourceLocations[0]?.pageNumber}).`,
          findingAId: a.findingId,
          findingBId: b.findingId,
          sourceLocations: [
            ...a.sourceLocations.slice(0, 1),
            ...b.sourceLocations.slice(0, 1),
          ],
          resolutionStatus: "UNRESOLVED_CONFLICT",
        });
      }
    }
  }

  // Identify missing-evidence items: party allegations with no corresponding judicial finding/observation
  const courtFindings = consolidated.filter(
    (f) =>
      f.attribution === "JUDICIAL_FINDING" ||
      f.attribution === "COURT_OBSERVATION"
  );
  const missingEvidence: MissingEvidenceItem[] = [];

  for (const f of consolidated) {
    if (f.attribution !== "PARTY_ALLEGATION") continue;
    const fTokens = tokenCache.get(f.findingId)!;
    const hasJudicialAddress = courtFindings.some(
      (cf) => jaccardSimilarity(fTokens, tokenCache.get(cf.findingId)!) >= 0.25
    );
    if (!hasJudicialAddress) {
      missingEvidence.push({
        itemId: `missing-${missingEvidence.length + 1}`,
        description: `Party allegation on Page ${f.sourceLocations[0]?.pageNumber} has no corresponding judicial finding or observation in consolidated segments.`,
        relatedFindingId: f.findingId,
        sourceLocation: f.sourceLocations[0]!,
      });
    }
  }

  const unresolvedQuestions = Array.from(
    new Set(completedSegments.flatMap((s) => s.unresolvedQuestions))
  );

  const findingsWithValidPage = consolidated.filter((f) =>
    f.sourceLocations.every((l) => l.pageNumber >= 1)
  ).length;
  const provenanceCoverageRatio =
    consolidated.length === 0 ? 1 : findingsWithValidPage / consolidated.length;

  return {
    documentId: params.documentId,
    analysisVersion: CONSOLIDATION_VERSION,
    consolidatedAt: new Date().toISOString(),
    findings: consolidated,
    conflicts,
    missingEvidence,
    unresolvedQuestions,
    stats: {
      totalRawFindings: orderedRaw.length,
      consolidatedFindingCount: consolidated.length,
      duplicateMergedCount,
      conflictCount: conflicts.length,
      missingEvidenceCount: missingEvidence.length,
      provenanceCoverageRatio,
    },
  };
}
