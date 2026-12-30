import { z } from "zod";

export const FindingCategorySchema = z.enum([
  "FACTS",
  "LEGAL_ISSUES",
  "STATUTES_AND_PROVISIONS",
  "CASE_LAW_AND_PRECEDENTS",
  "PARTY_ARGUMENTS",
  "COURT_OBSERVATIONS",
  "JUDICIAL_FINDINGS",
  "COURT_REASONING",
  "PROCEDURAL_HISTORY",
  "INTERIM_OR_FINAL_DECISIONS",
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const StatementAttributionSchema = z.enum([
  "PARTY_ALLEGATION",
  "COUNSEL_ARGUMENT",
  "COURT_OBSERVATION",
  "JUDICIAL_FINDING",
  "PROCEDURAL_RECORD",
]);
export type StatementAttribution = z.infer<typeof StatementAttributionSchema>;

export const VerificationStatusSchema = z.enum([
  "EXTRACTED_CANDIDATE",
  "VERIFIED_SOURCE",
  "UNRESOLVED",
]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const ConfidenceLevelSchema = z.enum(["HIGH", "MEDIUM", "LOW"]);
export type ConfidenceLevel = z.infer<typeof ConfidenceLevelSchema>;

export const SectionFindingSchema = z.object({
  findingId: z.string().min(1),
  category: FindingCategorySchema,
  attribution: StatementAttributionSchema,
  statement: z.string().min(5).max(1500),
  supportingPassage: z.string().min(3).max(2000),
  pageNumber: z.number().int().min(1),
  paragraphNumber: z.number().int().min(1).nullable(),
  sectionHeading: z.string().max(300).nullable(),
  sourceSegmentId: z.string().min(1),
  confidence: ConfidenceLevelSchema,
  verificationStatus: VerificationStatusSchema,
});
export type SectionFinding = z.infer<typeof SectionFindingSchema>;

export const SectionAnalysisOutputSchema = z.object({
  findings: z.array(SectionFindingSchema).max(60),
  unresolvedQuestions: z.array(z.string().min(3).max(500)).max(20),
  segmentSummary: z.string().min(1).max(1000),
});
export type SectionAnalysisOutput = z.infer<typeof SectionAnalysisOutputSchema>;

/**
 * Lightweight wire schema for Gemini `withStructuredOutput` (avoids .min/.max
 * state-machine explosion in Gemini's grammar-constrained decoder).
 */
export const SectionAnalysisWireSchema = z.object({
  findings: z.array(
    z.object({
      findingId: z.string(),
      category: FindingCategorySchema,
      attribution: StatementAttributionSchema,
      statement: z.string(),
      supportingPassage: z.string(),
      pageNumber: z.number().int(),
      paragraphNumber: z.number().int().optional(),
      sectionHeading: z.string().optional(),
      sourceSegmentId: z.string(),
      confidence: ConfidenceLevelSchema,
      verificationStatus: VerificationStatusSchema,
    })
  ),
  unresolvedQuestions: z.array(z.string()),
  segmentSummary: z.string(),
});

export interface SourceLocation {
  pageNumber: number;
  paragraphNumber: number | null;
  sectionHeading: string | null;
  sourceSegmentId: string;
  supportingPassage: string;
}

export interface ConsolidatedFinding {
  findingId: string;
  category: FindingCategory;
  attribution: StatementAttribution;
  statement: string;
  confidence: ConfidenceLevel;
  verificationStatus: VerificationStatus;
  chronologyOrder: number;
  sourceLocations: SourceLocation[];
  relatedFindingIds: string[];
  mergedFromCount: number;
}

export interface FindingConflict {
  conflictId: string;
  topic: string;
  description: string;
  findingAId: string;
  findingBId: string;
  sourceLocations: SourceLocation[];
  resolutionStatus: "UNRESOLVED_CONFLICT";
}

export interface MissingEvidenceItem {
  itemId: string;
  description: string;
  relatedFindingId: string;
  sourceLocation: SourceLocation;
}

export interface ConsolidatedAnalysisResult {
  documentId: string;
  analysisVersion: string;
  consolidatedAt: string;
  findings: ConsolidatedFinding[];
  conflicts: FindingConflict[];
  missingEvidence: MissingEvidenceItem[];
  unresolvedQuestions: string[];
  stats: {
    totalRawFindings: number;
    consolidatedFindingCount: number;
    duplicateMergedCount: number;
    conflictCount: number;
    missingEvidenceCount: number;
    provenanceCoverageRatio: number;
  };
}
