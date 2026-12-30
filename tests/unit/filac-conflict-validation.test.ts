import { describe, expect, it } from "vitest";
import { consolidateLegalFindings } from "@/lib/ai/analysis/consolidation-engine";
import type { SegmentAnalysisRecord } from "@/lib/ai/analysis/section-analyzer";
import {
  validateAndGroundFilacSection,
  validateFilacCrossSectionConsistency,
} from "@/lib/ai/filac/filac-quality-validator";
import type {
  ConsolidatedAnalysisResult,
  SectionFinding,
} from "@/lib/ai/schemas/hierarchical-analysis.schema";

function makeSegment(findings: SectionFinding[]): SegmentAnalysisRecord {
  return {
    segmentId: "seg-1",
    segmentOrder: 0,
    anchorChunkIndex: 0,
    status: "COMPLETED",
    findings,
    unresolvedQuestions: [],
    segmentSummary: "Synthetic segment.",
    provider: "groq",
    modelName: "openai/gpt-oss-120b",
    tokensIn: 100,
    tokensOut: 50,
    retryCount: 0,
    durationMs: 50,
  };
}

function makeFinding(overrides: Partial<SectionFinding>): SectionFinding {
  return {
    findingId: "f-1",
    category: "JUDICIAL_FINDINGS",
    attribution: "JUDICIAL_FINDING",
    statement: "The Court held that the supply contract was valid and enforceable.",
    supportingPassage: "The supply contract is valid and enforceable.",
    pageNumber: 5,
    paragraphNumber: 1,
    sectionHeading: "JUDGMENT",
    sourceSegmentId: "seg-1",
    confidence: "HIGH",
    verificationStatus: "VERIFIED_SOURCE",
    ...overrides,
  };
}

describe("Phase 4.3 — FILAC Conflict & Legal Attribution Regression Tests", () => {
  it("flags genuine contradiction between judicial findings as CONFLICTED", () => {
    const consolidated = consolidateLegalFindings({
      documentId: "doc-1",
      segmentResults: [
        makeSegment([
          makeFinding({
            findingId: "f-1",
            statement: "The Court held that the supply contract was valid and enforceable.",
            pageNumber: 5,
          }),
          makeFinding({
            findingId: "f-2",
            statement: "The Court held that the supply contract was not valid or enforceable.",
            pageNumber: 12,
          }),
        ]),
      ],
    });

    expect(consolidated.conflicts).toHaveLength(1);
    const findingIds = consolidated.findings.map((f) => f.findingId);

    const secRes = validateAndGroundFilacSection({
      sectionKey: "CONCLUSION",
      consolidated,
      totalPageCount: 20,
      llmOutput: {
        summaryText: "Conflicting judicial holdings exist on contract validity.",
        claims: [
          {
            claimId: "c-1",
            statement: "The contract validity holding is conflicted in the record.",
            category: "JUDICIAL_FINDINGS",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds,
          },
        ],
        missingEvidenceNotes: [],
      },
    });

    expect(secRes.valid).toBe(true);
    expect(secRes.section.validationStatus).toBe("CONFLICTED");
    expect(secRes.section.claims[0]!.validationStatus).toBe("CONFLICTED");
  });

  it("distinguishes PARTY_ALLEGATION and rejects misrepresenting it as JUDICIAL_FINDING in APPLICATION", () => {
    const consolidated = consolidateLegalFindings({
      documentId: "doc-1",
      segmentResults: [
        makeSegment([
          makeFinding({
            findingId: "f-party",
            category: "PARTY_ARGUMENTS",
            attribution: "PARTY_ALLEGATION",
            statement: "Plaintiff alleged that Defendant forged the delivery receipt.",
            pageNumber: 2,
          }),
        ]),
      ],
    });

    const partyFact = validateAndGroundFilacSection({
      sectionKey: "FACTS",
      consolidated,
      totalPageCount: 10,
      llmOutput: {
        summaryText: "Plaintiff alleged forgery.",
        claims: [
          {
            claimId: "c-fact",
            statement: "Plaintiff alleged that Defendant forged the delivery receipt.",
            category: "PARTY_ARGUMENTS",
            attribution: "PARTY_ALLEGATION",
            confidence: "HIGH",
            findingIds: [consolidated.findings[0]!.findingId],
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(partyFact.valid).toBe(true);
    expect(partyFact.section.claims[0]!.validationStatus).toBe("PARTIALLY_VERIFIED");

    const mislabeledApp = validateAndGroundFilacSection({
      sectionKey: "APPLICATION",
      consolidated,
      totalPageCount: 10,
      llmOutput: {
        summaryText: "Court found forgery.",
        claims: [
          {
            claimId: "c-app",
            statement: "The Court found that Defendant forged the receipt.",
            category: "JUDICIAL_FINDINGS",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds: [consolidated.findings[0]!.findingId],
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(mislabeledApp.valid).toBe(false);
    expect(mislabeledApp.reasons.some((r) => /misrepresents/i.test(r))).toBe(true);
  });

  it("rejects COUNSEL_ARGUMENT misrepresented as JUDICIAL_FINDING in APPLICATION", () => {
    const consolidated = consolidateLegalFindings({
      documentId: "doc-1",
      segmentResults: [
        makeSegment([
          makeFinding({
            findingId: "f-counsel",
            category: "PARTY_ARGUMENTS",
            attribution: "COUNSEL_ARGUMENT",
            statement: "Counsel argued that limitation expired under Article 55.",
            pageNumber: 4,
          }),
        ]),
      ],
    });

    const res = validateAndGroundFilacSection({
      sectionKey: "APPLICATION",
      consolidated,
      totalPageCount: 10,
      llmOutput: {
        summaryText: "Limitation expired.",
        claims: [
          {
            claimId: "c-app",
            statement: "The Court held that limitation expired under Article 55.",
            category: "JUDICIAL_FINDINGS",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds: [consolidated.findings[0]!.findingId],
          },
        ],
        missingEvidenceNotes: [],
      },
    });

    expect(res.valid).toBe(false);
    expect(res.reasons.some((r) => /misrepresents/i.test(r))).toBe(true);
  });

  it("preserves PROCEDURAL_RECORD separately from final JUDICIAL_FINDING", () => {
    const consolidated = consolidateLegalFindings({
      documentId: "doc-1",
      segmentResults: [
        makeSegment([
          makeFinding({
            findingId: "f-proc",
            category: "PROCEDURAL_HISTORY",
            attribution: "PROCEDURAL_RECORD",
            statement: "The trial court admitted the appeal on 12 January 2024.",
            pageNumber: 1,
          }),
          makeFinding({
            findingId: "f-final",
            category: "INTERIM_OR_FINAL_DECISIONS",
            attribution: "JUDICIAL_FINDING",
            statement: "The Supreme Court allowed the appeal and awarded costs.",
            pageNumber: 9,
          }),
        ]),
      ],
    });

    expect(consolidated.conflicts).toHaveLength(0);

    const factsRes = validateAndGroundFilacSection({
      sectionKey: "FACTS",
      consolidated,
      totalPageCount: 10,
      llmOutput: {
        summaryText: "Appeal admitted on 12 January 2024.",
        claims: [
          {
            claimId: "c-proc",
            statement: "The trial court admitted the appeal on 12 January 2024.",
            category: "PROCEDURAL_HISTORY",
            attribution: "PROCEDURAL_RECORD",
            confidence: "HIGH",
            findingIds: [consolidated.findings[0]!.findingId],
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(factsRes.valid).toBe(true);
    expect(factsRes.section.validationStatus).toBe("VERIFIED");
  });

  it("marks compatible statements as VERIFIED without false conflicts", () => {
    const consolidated = consolidateLegalFindings({
      documentId: "doc-1",
      segmentResults: [
        makeSegment([
          makeFinding({
            findingId: "f-a",
            statement: "Defendant breached Clause 4 by delivering goods late.",
            pageNumber: 3,
          }),
          makeFinding({
            findingId: "f-b",
            statement: "The Court awarded USD 25,000 in damages under Section 73.",
            pageNumber: 8,
          }),
        ]),
      ],
    });

    expect(consolidated.conflicts).toHaveLength(0);

    const sec = validateAndGroundFilacSection({
      sectionKey: "CONCLUSION",
      consolidated,
      totalPageCount: 10,
      llmOutput: {
        summaryText: "Breach established; damages awarded.",
        claims: [
          {
            claimId: "c-1",
            statement: "Defendant breached Clause 4 and owes USD 25,000.",
            category: "JUDICIAL_FINDINGS",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds: consolidated.findings.map((f) => f.findingId),
          },
        ],
        missingEvidenceNotes: [],
      },
    });

    expect(sec.valid).toBe(true);
    expect(sec.section.validationStatus).toBe("VERIFIED");
    const consistency = validateFilacCrossSectionConsistency({
      facts: sec.section,
      issues: sec.section,
      law: sec.section,
      application: sec.section,
      conclusion: sec.section,
      consolidated,
    });
    expect(consistency.overallValidationStatus).toBe("VERIFIED");
  });

  it("handles missing evidence references and invalid citations", () => {
    const consolidated: ConsolidatedAnalysisResult = consolidateLegalFindings({
      documentId: "doc-1",
      segmentResults: [
        makeSegment([
          makeFinding({
            findingId: "f-out-of-bounds",
            pageNumber: 99,
          }),
        ]),
      ],
    });

    // Missing evidence references
    const missingRefRes = validateAndGroundFilacSection({
      sectionKey: "LAW",
      consolidated,
      totalPageCount: 10,
      llmOutput: {
        summaryText: "Statute cited.",
        claims: [
          {
            claimId: "c-law",
            statement: "Section 73 governs damages.",
            category: "STATUTES_AND_PROVISIONS",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds: [],
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(missingRefRes.valid).toBe(false);
    expect(missingRefRes.section.claims[0]!.validationStatus).toBe("UNVERIFIED");

    // Unknown findingId & out-of-range pageNumber
    const invalidCitationRes = validateAndGroundFilacSection({
      sectionKey: "FACTS",
      consolidated,
      totalPageCount: 10,
      llmOutput: {
        summaryText: "Facts.",
        claims: [
          {
            claimId: "c-bad",
            statement: "Claim with bad citation.",
            category: "FACTS",
            attribution: "JUDICIAL_FINDING",
            confidence: "HIGH",
            findingIds: ["nonexistent-id", consolidated.findings[0]!.findingId],
          },
        ],
        missingEvidenceNotes: [],
      },
    });
    expect(invalidCitationRes.valid).toBe(false);
    expect(
      invalidCitationRes.reasons.some((r) => /unknown findingId/i.test(r))
    ).toBe(true);
    expect(
      invalidCitationRes.reasons.some((r) => /out-of-range pageNumber/i.test(r))
    ).toBe(true);
  });
});
