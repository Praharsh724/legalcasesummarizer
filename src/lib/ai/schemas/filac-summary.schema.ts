import { z } from "zod";
import {
  ConfidenceLevelSchema,
  FindingCategorySchema,
  StatementAttributionSchema,
  VerificationStatusSchema,
} from "@/lib/ai/schemas/hierarchical-analysis.schema";
import type { SummaryRecord } from "@/lib/repositories/types";

export const FILAC_SUMMARY_VERSION = "3.4.0";

export const FilacSectionKeySchema = z.enum([
  "FACTS",
  "ISSUES",
  "LAW",
  "APPLICATION",
  "CONCLUSION",
]);
export type FilacSectionKey = z.infer<typeof FilacSectionKeySchema>;

export const FilacValidationStatusSchema = z.enum([
  "VERIFIED",
  "PARTIALLY_VERIFIED",
  "UNVERIFIED",
  "CONFLICTED",
  "NOT_AVAILABLE_IN_SOURCE",
]);
export type FilacValidationStatus = z.infer<typeof FilacValidationStatusSchema>;

export const EvidenceReferenceSchema = z.object({
  findingId: z.string().min(1),
  documentId: z.string().min(1),
  segmentId: z.string().nullable(),
  pageNumber: z.number().int().min(1),
  paragraphNumber: z.number().int().min(1).nullable(),
  sourcePassage: z.string().min(1).max(2000),
  attribution: StatementAttributionSchema,
  verificationStatus: VerificationStatusSchema,
});
export type EvidenceReference = z.infer<typeof EvidenceReferenceSchema>;

export const FilacClaimSchema = z.object({
  claimId: z.string().min(1),
  statement: z.string().min(3).max(2000),
  category: FindingCategorySchema,
  attribution: StatementAttributionSchema,
  confidence: ConfidenceLevelSchema,
  validationStatus: FilacValidationStatusSchema,
  evidenceReferences: z.array(EvidenceReferenceSchema),
});
export type FilacClaim = z.infer<typeof FilacClaimSchema>;

export const FilacSectionLlmOutputSchema = z.object({
  summaryText: z.string().min(1).max(8000),
  claims: z.array(
    z.object({
      claimId: z.string().min(1),
      statement: z.string().min(3).max(2000),
      category: FindingCategorySchema,
      attribution: StatementAttributionSchema,
      confidence: ConfidenceLevelSchema,
      findingIds: z.array(z.string().min(1)),
    })
  ),
  missingEvidenceNotes: z.array(z.string().max(500)).max(20),
});
export type FilacSectionLlmOutput = z.infer<typeof FilacSectionLlmOutputSchema>;

export const FilacSectionLlmWireSchema = z.object({
  summaryText: z.string(),
  claims: z.array(
    z.object({
      claimId: z.string(),
      statement: z.string(),
      category: FindingCategorySchema,
      attribution: StatementAttributionSchema,
      confidence: ConfidenceLevelSchema,
      findingIds: z.array(z.string()),
    })
  ),
  missingEvidenceNotes: z.array(z.string()),
});

export const FilacSectionSchema = z.object({
  key: FilacSectionKeySchema,
  title: z.string().min(1),
  summaryText: z.string().min(1),
  claims: z.array(FilacClaimSchema),
  validationStatus: FilacValidationStatusSchema,
  missingEvidenceNotes: z.array(z.string()),
});
export type FilacSection = z.infer<typeof FilacSectionSchema>;

export const FilacCaseMetadataSchema = z.object({
  caseTitle: z.string().nullable(),
  courtName: z.string().nullable(),
  caseNumber: z.string().nullable(),
  judgmentDate: z.string().nullable(),
  judges: z.array(z.string()),
  parties: z.object({
    petitioner: z.string().nullable(),
    respondent: z.string().nullable(),
  }),
  documentId: z.string().min(1),
  summaryVersion: z.string().min(1),
  generatedAt: z.string().min(1),
  sourceDocumentReference: z.string().min(1),
});
export type FilacCaseMetadata = z.infer<typeof FilacCaseMetadataSchema>;

export const FilacCoverageSchema = z.object({
  completedSegments: z.number().int().min(0),
  totalSegments: z.number().int().min(0),
  failedSegments: z.number().int().min(0),
  coverageRatio: z.number().min(0).max(1),
  incompleteDisclosure: z.string().nullable(),
});
export type FilacCoverage = z.infer<typeof FilacCoverageSchema>;

export const FilacSummaryPayloadSchema = z.object({
  summaryId: z.string().min(1),
  jobId: z.string().min(1),
  version: z.number().int().min(1),
  schemaVersion: z.string().min(1),
  status: z.enum(["PROVISIONAL", "COMPLETED", "PARTIAL_FAILURE", "FAILED"]),
  isProvisional: z.boolean().optional(),
  coverage: FilacCoverageSchema.optional(),
  caseMetadata: FilacCaseMetadataSchema,
  facts: FilacSectionSchema,
  issues: FilacSectionSchema,
  law: FilacSectionSchema,
  application: FilacSectionSchema,
  conclusion: FilacSectionSchema,
  overallValidationStatus: FilacValidationStatusSchema,
  unresolvedContradictions: z.array(z.string()),
  generationMetrics: z.object({
    modelName: z.string(),
    provider: z.string(),
    modelCalls: z.number().int().min(0),
    tokensIn: z.number().int().min(0),
    tokensOut: z.number().int().min(0),
    durationMs: z.number().int().min(0),
    retryCount: z.number().int().min(0),
  }),
});
export type FilacSummaryPayload = z.infer<typeof FilacSummaryPayloadSchema>;

export interface BackwardCompatibleFilacView {
  id: string;
  framework: "FILAC";
  historicalMappedFromIrac: boolean;
  facts: string;
  issues: string;
  law: string;
  application: string;
  conclusion: string;
  createdAt: Date;
}

/**
 * Maps legacy IRAC SummaryRecord (`analysis` column) to canonical FILAC
 * (`application` field) without mutating or deleting historical data.
 */
export function mapHistoricalSummaryToFilacView(
  summary: SummaryRecord
): BackwardCompatibleFilacView {
  return {
    id: summary.id,
    framework: "FILAC",
    historicalMappedFromIrac: !summary.documentId,
    facts: summary.facts,
    issues: summary.issues,
    law: summary.law,
    application: summary.analysis,
    conclusion: summary.conclusion,
    createdAt: summary.createdAt,
  };
}
