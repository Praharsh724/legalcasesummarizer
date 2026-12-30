import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  AuthenticationError,
  authenticateSupabaseRequest,
  type SupabaseSessionVerifier,
} from "@/lib/auth/supabase-auth";
import { getPrismaClient } from "@/lib/db/prisma";
import { PrismaUserRepository } from "@/lib/repositories/user.repository";
import { PrismaDocumentChunkRepository } from "@/lib/repositories/document-chunk.repository";
import { PrismaUsageEventRepository } from "@/lib/repositories/usage-event.repository";
import type {
  DocumentChunkRepository,
  UsageEventRepository,
  UserRepository,
} from "@/lib/repositories/types";
import { retrieveRelevantPassages } from "@/lib/ai/retrieval/rag-retrieval.service";
import { answerLegalQuestionWithRag } from "@/lib/ai/chains/legal-workflows";
import { AIProviderError } from "@/lib/ai/utils/provider-error";
import { QuotaExceededError, UsageService } from "@/lib/services/usage.service";

const RagQuerySchema = z.object({
  question: z.string().trim().min(3).max(2000),
  documentIds: z.array(z.string().uuid()).max(20).optional(),
  topK: z.number().int().min(1).max(20).optional(),
  minSimilarity: z.number().min(0).max(1).optional(),
});

export interface RagQueryDeps {
  userRepository: UserRepository;
  chunkRepository: DocumentChunkRepository;
  usageEventRepository: UsageEventRepository;
  verifySession?: SupabaseSessionVerifier;
}

function getDefaultDeps(): RagQueryDeps {
  const prisma = getPrismaClient();
  return {
    userRepository: new PrismaUserRepository(prisma),
    chunkRepository: new PrismaDocumentChunkRepository(prisma),
    usageEventRepository: new PrismaUsageEventRepository(prisma),
  };
}

export async function handleRagQuery(
  request: NextRequest,
  deps: RagQueryDeps = getDefaultDeps()
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    const usageService = new UsageService(deps.usageEventRepository);
    await usageService.assertWithinDailyQuota(user.id);

    const body = RagQuerySchema.parse(await request.json());

    const passages = await retrieveRelevantPassages({
      userId: user.id,
      query: body.question,
      topK: body.topK ?? 5,
      minSimilarity: body.minSimilarity ?? 0.35,
      documentIds: body.documentIds,
      chunkRepository: deps.chunkRepository,
    });

    const answer = await answerLegalQuestionWithRag({
      question: body.question,
      passages,
    });

    await usageService.recordUsage({
      userId: user.id,
      provider: answer.provider,
      modelName: answer.modelName,
      tokensIn: answer.usage.tokensIn,
      tokensOut: answer.usage.tokensOut,
    });

    return NextResponse.json(
      {
        response: answer.data,
        passagesRetrieved: passages.length,
      },
      { status: 200 }
    );
  } catch (error: unknown) {
    if (error instanceof AuthenticationError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 401 }
      );
    }
    if (error instanceof QuotaExceededError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 429 }
      );
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: error.message, code: "VALIDATION_ERROR" },
        { status: 400 }
      );
    }
    if (error instanceof AIProviderError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode }
      );
    }
    return NextResponse.json({ error: "RAG query failed." }, { status: 500 });
  }
}
