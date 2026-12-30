import type {
  ConsolidatedAnalysisResult,
  ConsolidatedFinding,
} from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type {
  EvidenceReference,
  FilacClaim,
  FilacSection,
  FilacSectionKey,
  FilacSectionLlmOutput,
  FilacValidationStatus,
} from "@/lib/ai/schemas/filac-summary.schema";

export interface FilacSectionValidationResult {
  valid: boolean;
  reasons: string[];
  section: FilacSection;
}

const SECTION_TITLES: Record<FilacSectionKey, string> = {
  FACTS: "Facts",
  ISSUES: "Issues",
  LAW: "Law",
  APPLICATION: "Application",
  CONCLUSION: "Conclusion",
};

function buildEvidenceFromFinding(
  finding: ConsolidatedFinding,
  documentId: string
): EvidenceReference[] {
  return finding.sourceLocations.map((loc) => ({
    findingId: finding.findingId,
    documentId,
    segmentId: loc.sourceSegmentId ?? null,
    pageNumber: loc.pageNumber,
    paragraphNumber: loc.paragraphNumber ?? null,
    sourcePassage: loc.supportingPassage,
    attribution: finding.attribution,
    verificationStatus: finding.verificationStatus,
  }));
}

/**
 * Validates and grounds a generated FILAC section strictly against Phase 3.3
 * consolidated findings and original document provenance.
 */
export function validateAndGroundFilacSection(params: {
  sectionKey: FilacSectionKey;
  llmOutput: FilacSectionLlmOutput;
  consolidated: ConsolidatedAnalysisResult;
  totalPageCount: number;
  knownAuthorities?: string[];
}): FilacSectionValidationResult {
  const reasons: string[] = [];
  const findingMap = new Map<string, ConsolidatedFinding>();
  for (const f of params.consolidated.findings) {
    findingMap.set(f.findingId, f);
  }

  const conflictedIds = new Set<string>();
  for (const c of params.consolidated.conflicts) {
    conflictedIds.add(c.findingAId);
    conflictedIds.add(c.findingBId);
  }

  const groundedClaims: FilacClaim[] = [];

  for (let i = 0; i < params.llmOutput.claims.length; i += 1) {
    const rawClaim = params.llmOutput.claims[i];
    const matchedFindings: ConsolidatedFinding[] = [];

    for (const fid of rawClaim.findingIds) {
      const found = findingMap.get(fid);
      if (!found) {
        reasons.push(
          `${params.sectionKey} claim[${i}] references unknown findingId="${fid}".`
        );
      } else {
        matchedFindings.push(found);
      }
    }

    const evidenceReferences: EvidenceReference[] = matchedFindings.flatMap(
      (f) => buildEvidenceFromFinding(f, params.consolidated.documentId)
    );

    // Check page bounds on every evidence reference
    for (const ref of evidenceReferences) {
      if (ref.pageNumber < 1 || ref.pageNumber > params.totalPageCount) {
        reasons.push(
          `${params.sectionKey} claim[${i}] has out-of-range pageNumber=${ref.pageNumber}.`
        );
      }
    }

    // Legal quality rule: FACTS cannot mark PARTY_ALLEGATION as VERIFIED established fact
    if (
      params.sectionKey === "FACTS" &&
      rawClaim.attribution === "PARTY_ALLEGATION" &&
      matchedFindings.every((f) => f.attribution === "PARTY_ALLEGATION")
    ) {
      // Allowed as disputed/alleged fact, but validationStatus must not be VERIFIED
    }

    // Legal quality rule: APPLICATION cannot present COUNSEL_ARGUMENT as JUDICIAL_FINDING
    if (
      params.sectionKey === "APPLICATION" &&
      rawClaim.attribution === "JUDICIAL_FINDING" &&
      matchedFindings.length > 0 &&
      matchedFindings.every(
        (f) =>
          f.attribution === "COUNSEL_ARGUMENT" ||
          f.attribution === "PARTY_ALLEGATION"
      )
    ) {
      reasons.push(
        `${params.sectionKey} claim[${i}] misrepresents counsel/party submission as JUDICIAL_FINDING.`
      );
    }

    // Legal quality rule: LAW citations must not fabricate unknown statutes/cases
    if (params.sectionKey === "LAW" && matchedFindings.length === 0) {
      reasons.push(
        `LAW claim[${i}] has no supporting Phase 3.3 authority finding.`
      );
    }

    let claimStatus: FilacValidationStatus;
    if (evidenceReferences.length === 0) {
      claimStatus = "UNVERIFIED";
    } else if (matchedFindings.some((f) => conflictedIds.has(f.findingId))) {
      claimStatus = "CONFLICTED";
    } else if (
      rawClaim.attribution === "PARTY_ALLEGATION" ||
      rawClaim.attribution === "COUNSEL_ARGUMENT"
    ) {
      claimStatus = "PARTIALLY_VERIFIED";
    } else {
      claimStatus = "VERIFIED";
    }

    groundedClaims.push({
      claimId: rawClaim.claimId || `${params.sectionKey.toLowerCase()}-${i + 1}`,
      statement: rawClaim.statement,
      category: rawClaim.category,
      attribution: rawClaim.attribution,
      confidence: rawClaim.confidence,
      validationStatus: claimStatus,
      evidenceReferences,
    });
  }

  let sectionStatus: FilacValidationStatus;
  if (groundedClaims.length === 0) {
    sectionStatus =
      params.llmOutput.summaryText.toLowerCase().includes("not available") ||
      params.llmOutput.missingEvidenceNotes.length > 0
        ? "NOT_AVAILABLE_IN_SOURCE"
        : "UNVERIFIED";
  } else if (groundedClaims.some((c) => c.validationStatus === "CONFLICTED")) {
    sectionStatus = "CONFLICTED";
  } else if (groundedClaims.every((c) => c.validationStatus === "VERIFIED")) {
    sectionStatus = "VERIFIED";
  } else if (groundedClaims.some((c) => c.validationStatus === "VERIFIED" || c.validationStatus === "PARTIALLY_VERIFIED")) {
    sectionStatus = "PARTIALLY_VERIFIED";
  } else {
    sectionStatus = "UNVERIFIED";
  }

  return {
    valid: reasons.length === 0,
    reasons,
    section: {
      key: params.sectionKey,
      title: SECTION_TITLES[params.sectionKey],
      summaryText: params.llmOutput.summaryText,
      claims: groundedClaims,
      validationStatus: sectionStatus,
      missingEvidenceNotes: params.llmOutput.missingEvidenceNotes,
    },
  };
}

/**
 * Cross-checks internal consistency across all 5 FILAC sections and derives
 * the overall validation status.
 */
export function validateFilacCrossSectionConsistency(params: {
  facts: FilacSection;
  issues: FilacSection;
  law: FilacSection;
  application: FilacSection;
  conclusion: FilacSection;
  consolidated: ConsolidatedAnalysisResult;
}): {
  consistent: boolean;
  warnings: string[];
  overallValidationStatus: FilacValidationStatus;
} {
  const warnings: string[] = [];
  const sections = [
    params.facts,
    params.issues,
    params.law,
    params.application,
    params.conclusion,
  ];

  if (
    params.consolidated.unresolvedQuestions.length > 0 &&
    params.conclusion.validationStatus === "VERIFIED" &&
    params.conclusion.missingEvidenceNotes.length === 0
  ) {
    warnings.push(
      "Source contains unresolved questions; conclusion should note unresolved issues."
    );
  }

  if (
    params.issues.claims.length > 0 &&
    params.application.claims.length === 0
  ) {
    warnings.push("Issues were identified but Application section has no grounded claims.");
  }

  let overallValidationStatus: FilacValidationStatus = "VERIFIED";
  if (sections.some((s) => s.validationStatus === "CONFLICTED")) {
    overallValidationStatus = "CONFLICTED";
  } else if (sections.some((s) => s.validationStatus === "UNVERIFIED")) {
    overallValidationStatus = "PARTIALLY_VERIFIED";
  } else if (sections.some((s) => s.validationStatus === "PARTIALLY_VERIFIED" || s.validationStatus === "NOT_AVAILABLE_IN_SOURCE")) {
    overallValidationStatus = "PARTIALLY_VERIFIED";
  }

  return {
    consistent: warnings.length === 0,
    warnings,
    overallValidationStatus,
  };
}
