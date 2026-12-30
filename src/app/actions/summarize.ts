"use server";

import { z } from "zod";
import { summarizeLegalDocumentText } from "@/lib/ai/chains/legal-workflows";
import type { LegalSummaryOutput } from "@/lib/ai/schemas/legal-summary.schema";
import {
  AuthorizationError,
  authenticateSupabaseRequest,
} from "@/lib/auth/supabase-auth";
import { getPrismaClient } from "@/lib/db/prisma";
import { extractDocumentText } from "@/lib/documents/extractor";
import { parseDataUri, validateDocumentBuffer } from "@/lib/documents/validation";
import { PrismaDocumentRepository } from "@/lib/repositories/document.repository";
import { PrismaSummaryRepository } from "@/lib/repositories/summary.repository";
import { PrismaUsageEventRepository } from "@/lib/repositories/usage-event.repository";
import { PrismaUserRepository } from "@/lib/repositories/user.repository";
import { UsageService } from "@/lib/services/usage.service";

const SummarizeDocumentInputSchema = z.object({
  documentDataUri: z
    .string()
    .min(1, "Document data URI is required."),
  documentId: z.string().uuid().optional(),
  fileName: z.string().optional(),
  wordCount: z.number().int().positive().max(5000).optional(),
});

export type SummarizeDocumentInput = z.infer<typeof SummarizeDocumentInputSchema>;
export type SummarizeDocumentOutput = LegalSummaryOutput;

/**
 * Legacy Server Action for legal document summarization powered by LangChain.js + Gemini.
 * Now enforces Supabase Auth, optional documentId ownership verification, and daily quotas.
 */
export async function summarizeDocument(
  input: SummarizeDocumentInput
): Promise<SummarizeDocumentOutput> {
  const prisma = getPrismaClient();
  const { user } = await authenticateSupabaseRequest({
    userRepository: new PrismaUserRepository(prisma),
  });

  const usageService = new UsageService(new PrismaUsageEventRepository(prisma));
  await usageService.assertWithinDailyQuota(user.id);

  const parsedInput = SummarizeDocumentInputSchema.parse(input);

  if (parsedInput.documentId) {
    const docRepo = new PrismaDocumentRepository(prisma);
    const ownedDoc = await docRepo.findByIdForUser(
      parsedInput.documentId,
      user.id
    );
    if (!ownedDoc) {
      throw new AuthorizationError(
        "Document not found or you do not have permission to summarize it."
      );
    }
  }

  const { buffer, mimeType } = parseDataUri(parsedInput.documentDataUri);
  const validated = validateDocumentBuffer({
    buffer,
    fileName: parsedInput.fileName ?? "uploaded-document",
    declaredMimeType: mimeType,
  });

  const extracted = await extractDocumentText({
    buffer: validated.buffer,
    detectedType: validated.detectedType,
  });

  if (!extracted.fullText || extracted.fullText.trim().length < 20) {
    throw new Error(
      "Could not extract readable text from the uploaded document."
    );
  }

  const result = await summarizeLegalDocumentText({
    documentText: extracted.fullText,
    wordCount: parsedInput.wordCount,
  });

  const summaryRepo = new PrismaSummaryRepository(prisma);
  await summaryRepo.create({
    userId: user.id,
    documentId: parsedInput.documentId ?? null,
    ...result.data,
  });

  await usageService.recordUsage({
    userId: user.id,
    provider: result.provider,
    modelName: result.modelName,
    tokensIn: result.usage.tokensIn,
    tokensOut: result.usage.tokensOut,
  });

  return result.data;
}
