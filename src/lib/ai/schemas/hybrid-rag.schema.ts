import { z } from "zod";
import { FilacSectionKeySchema } from "@/lib/ai/schemas/filac-summary.schema";

export const HYBRID_INDEX_VERSION = "3.5.0";
export const FILAC_CHUNK_INDEX_OFFSET = 100_000;

export const RagCollectionTypeSchema = z.enum([
  "FILAC_KNOWLEDGE",
  "ORIGINAL_EVIDENCE",
]);
export type RagCollectionType = z.infer<typeof RagCollectionTypeSchema>;

export const QueryIntentSchema = z.object({
  legalTopic: z.string(),
  targetSections: z.array(FilacSectionKeySchema),
  needsExactWording: z.boolean(),
  needsDetailedReasoning: z.boolean(),
  needsCitationConfirmation: z.boolean(),
});
export type QueryIntent = z.infer<typeof QueryIntentSchema>;

export const HybridCitationSchema = z.object({
  sourceType: RagCollectionTypeSchema,
  documentId: z.string().min(1),
  documentName: z.string().min(1),
  chunkId: z.string().min(1),
  filacSection: FilacSectionKeySchema.nullable(),
  findingId: z.string().nullable(),
  pageNumber: z.number().int().nullable(),
  paragraphNumber: z.number().int().nullable(),
  excerpt: z.string().min(1).max(2000),
  attribution: z.string().nullable(),
  similarity: z.number().min(0).max(1),
});
export type HybridCitation = z.infer<typeof HybridCitationSchema>;

export const HybridQaVerificationStatusSchema = z.enum([
  "VERIFIED",
  "PARTIALLY_VERIFIED",
  "INSUFFICIENT_EVIDENCE",
  "CONFLICTED",
]);
export type HybridQaVerificationStatus = z.infer<
  typeof HybridQaVerificationStatusSchema
>;

export const HybridLegalQaLlmOutputSchema = z.object({
  answer: z.string().min(1).max(4000),
  explanation: z.string().min(1).max(4000),
  relevantFilacSections: z.array(FilacSectionKeySchema),
  citedChunkIds: z.array(z.string().min(1)),
  uncertaintyOrLimitations: z.string().max(1500),
  hasConflictingPassages: z.boolean(),
});
export type HybridLegalQaLlmOutput = z.infer<typeof HybridLegalQaLlmOutputSchema>;

export const HybridLegalQaLlmWireSchema = z.object({
  answer: z.string(),
  explanation: z.string(),
  relevantFilacSections: z.array(FilacSectionKeySchema),
  citedChunkIds: z.array(z.string()),
  uncertaintyOrLimitations: z.string(),
  hasConflictingPassages: z.boolean(),
});

export interface HybridLegalQaResponse {
  queryId: string;
  documentId: string | null;
  question: string;
  answer: string;
  explanation: string;
  relevantFilacSections: string[];
  supportingEvidence: HybridCitation[];
  citations: HybridCitation[];
  verificationStatus: HybridQaVerificationStatus;
  uncertaintyOrLimitations: string;
  metrics: {
    cacheHit: boolean;
    filacPassagesCount: number;
    evidencePassagesCount: number;
    retrievalLatencyMs: number;
    generationLatencyMs: number;
    tokensIn: number;
    tokensOut: number;
    modelCalls: number;
  };
  createdAt: string;
}
