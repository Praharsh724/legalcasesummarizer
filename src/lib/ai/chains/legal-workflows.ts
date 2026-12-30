import { AI_CONFIG } from "@/lib/ai/config/ai-config";
import { getAIProvider } from "@/lib/ai/providers/registry";
import {
  buildIracSummaryUserPrompt,
  buildLegalRagQaUserPrompt,
  IRAC_SUMMARY_SYSTEM_PROMPT,
  LEGAL_RAG_QA_SYSTEM_PROMPT,
} from "@/lib/ai/prompts/legal-prompts";
import {
  LegalQaResponseSchema,
  LegalSummarySchema,
  type LegalQaResponse,
  type LegalSummaryOutput,
} from "@/lib/ai/schemas/legal-summary.schema";
import type { AIProviderName, StructuredGenerationResult } from "@/lib/ai/types";
import type { SimilarChunkMatch } from "@/lib/repositories/types";

export async function summarizeLegalDocumentText(params: {
  documentText: string;
  wordCount?: number;
  providerName?: AIProviderName;
  userId?: string;
  documentId?: string;
}): Promise<StructuredGenerationResult<LegalSummaryOutput>> {
  const provider =
    getAIProvider(params.providerName ?? AI_CONFIG.defaultProvider);
  return provider.generateStructured({
    systemPrompt: IRAC_SUMMARY_SYSTEM_PROMPT,
    userPrompt: buildIracSummaryUserPrompt({
      documentText: params.documentText,
      wordCount: params.wordCount,
    }),
    schema: LegalSummarySchema,
    options: {
      telemetry: {
        userId: params.userId ?? null,
        documentId: params.documentId ?? null,
        processingStage: "legacy_summarize",
      },
    },
  });
}

export async function answerLegalQuestionWithRag(params: {
  question: string;
  passages: SimilarChunkMatch[];
  providerName?: AIProviderName;
  userId?: string;
  documentId?: string;
}): Promise<StructuredGenerationResult<LegalQaResponse>> {
  if (params.passages.length === 0) {
    return {
      data: {
        answer:
          "No relevant passages were found in the uploaded documents to answer this question.",
        extractedFacts: [],
        legalProvisions: [],
        modelAnalysis: "",
        limitationsOrGaps:
          "The uploaded documents did not contain matching content for this query.",
        citations: [],
      },
      provider: params.providerName ?? AI_CONFIG.defaultProvider,
      modelName: "none",
      usage: { tokensIn: 0, tokensOut: 0 },
      durationMs: 0,
    };
  }

  const provider =
    getAIProvider(params.providerName ?? AI_CONFIG.defaultProvider);
  return provider.generateStructured({
    systemPrompt: LEGAL_RAG_QA_SYSTEM_PROMPT,
    userPrompt: buildLegalRagQaUserPrompt({
      question: params.question,
      passages: params.passages.map((p) => ({
        documentId: p.documentId,
        documentName: p.fileName,
        chunkId: p.chunkId,
        pageNumber: p.pageNumber,
        content: p.content,
      })),
    }),
    schema: LegalQaResponseSchema,
    options: {
      telemetry: {
        userId: params.userId ?? null,
        documentId: params.documentId ?? params.passages[0]?.documentId ?? null,
        processingStage: "rag_query",
      },
    },
  });
}
