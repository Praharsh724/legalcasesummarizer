import { z } from "zod";

export const LegalSummarySchema = z.object({
  facts: z
    .string()
    .describe(
      "Detailed and comprehensive breakdown of all relevant facts of the case, parties, sequence of events, and key evidence."
    ),
  issues: z
    .string()
    .describe(
      "Clear and concise list of the legal questions and issues the court is asked to resolve."
    ),
  law: z
    .string()
    .describe(
      "Thorough explanation of applicable laws, statutes, precedents, and legal principles."
    ),
  analysis: z
    .string()
    .describe(
      "Detailed step-by-step analysis of how the court applies the law to the facts."
    ),
  conclusion: z
    .string()
    .describe("Final decision, holding, or outcome stated clearly."),
});

export type LegalSummaryOutput = z.infer<typeof LegalSummarySchema>;

export const LegalCitationSchema = z.object({
  documentId: z.string(),
  documentName: z.string(),
  chunkId: z.string(),
  pageNumber: z.number().int().nullable(),
  excerpt: z.string(),
});

export const LegalQaResponseSchema = z.object({
  answer: z
    .string()
    .describe("Direct answer grounded strictly in the retrieved legal passages."),
  extractedFacts: z.array(z.string()),
  legalProvisions: z.array(z.string()),
  modelAnalysis: z.string(),
  limitationsOrGaps: z
    .string()
    .describe(
      "Explicit statement of any information absent from the provided passages."
    ),
  citations: z.array(LegalCitationSchema),
});

export type LegalQaResponse = z.infer<typeof LegalQaResponseSchema>;
