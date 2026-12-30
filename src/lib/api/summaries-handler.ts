import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  AuthenticationError,
  authenticateSupabaseRequest,
  type SupabaseSessionVerifier,
} from "@/lib/auth/supabase-auth";
import { getPrismaClient } from "@/lib/db/prisma";
import { PrismaUserRepository } from "@/lib/repositories/user.repository";
import { PrismaSummaryRepository } from "@/lib/repositories/summary.repository";
import { PrismaUsageEventRepository } from "@/lib/repositories/usage-event.repository";
import type {
  SummaryRepository,
  UsageEventRepository,
  UserRepository,
} from "@/lib/repositories/types";
import { summarizeLegalDocumentText } from "@/lib/ai/chains/legal-workflows";
import { mapHistoricalSummaryToFilacView } from "@/lib/ai/schemas/filac-summary.schema";
import { AIProviderError } from "@/lib/ai/utils/provider-error";
import { extractDocumentText } from "@/lib/documents/extractor";
import {
  DocumentValidationError,
  parseDataUri,
  validateDocumentBuffer,
} from "@/lib/documents/validation";
import { checkRateLimit } from "@/lib/services/rate-limiter";
import { QuotaExceededError, UsageService } from "@/lib/services/usage.service";

const PostSummarySchema = z.object({
  documentDataUri: z.string().min(1),
  fileName: z.string().min(1).max(255).optional(),
  wordCount: z.number().int().positive().max(5000).optional(),
});

export interface SummariesRouteDeps {
  userRepository: UserRepository;
  summaryRepository: SummaryRepository;
  usageEventRepository: UsageEventRepository;
  verifySession?: SupabaseSessionVerifier;
}

function getDefaultDeps(): SummariesRouteDeps {
  const prisma = getPrismaClient();
  return {
    userRepository: new PrismaUserRepository(prisma),
    summaryRepository: new PrismaSummaryRepository(prisma),
    usageEventRepository: new PrismaUsageEventRepository(prisma),
  };
}

export async function handleGetSummaries(
  request: NextRequest,
  deps: SummariesRouteDeps = getDefaultDeps()
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    const { searchParams } = new URL(request.url);
    const limitParam = Number(searchParams.get("limit") ?? "20");
    const limit = Number.isFinite(limitParam)
      ? Math.max(1, Math.min(limitParam, 100))
      : 20;
    const cursor = searchParams.get("cursor") ?? undefined;
    const search = searchParams.get("search") ?? undefined;

    const result = await deps.summaryRepository.listByUser({
      userId: user.id,
      limit,
      cursor,
      search,
    });

    return NextResponse.json(
      {
        ...result,
        items: result.items.map((item) => ({
          ...item,
          ...mapHistoricalSummaryToFilacView(item),
        })),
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
    return NextResponse.json(
      { error: "Failed to fetch summaries." },
      { status: 500 }
    );
  }
}

export async function handlePostSummary(
  request: NextRequest,
  deps: SummariesRouteDeps = getDefaultDeps()
) {
  try {
    const { user } = await authenticateSupabaseRequest({
      authorizationHeader: request.headers.get("authorization"),
      userRepository: deps.userRepository,
      verifySession: deps.verifySession,
    });

    const rate = await checkRateLimit({
      key: `summaries:${user.id}`,
      limit: 20,
      windowSeconds: 60,
    });
    if (!rate.allowed) {
      return NextResponse.json(
        {
          error: "Rate limit exceeded. Please wait before retrying.",
          code: "RATE_LIMITED",
        },
        { status: 429 }
      );
    }

    const usageService = new UsageService(deps.usageEventRepository);
    await usageService.assertWithinDailyQuota(user.id);

    const body = PostSummarySchema.parse(await request.json());
    const { buffer, mimeType } = parseDataUri(body.documentDataUri);
    const validated = validateDocumentBuffer({
      buffer,
      fileName: body.fileName ?? "uploaded-document",
      declaredMimeType: mimeType,
    });

    const extracted = await extractDocumentText({
      buffer: validated.buffer,
      detectedType: validated.detectedType,
    });

    if (!extracted.fullText || extracted.fullText.trim().length < 20) {
      return NextResponse.json(
        { error: "Could not extract readable text from the uploaded document." },
        { status: 400 }
      );
    }

    const aiResult = await summarizeLegalDocumentText({
      documentText: extracted.fullText,
      wordCount: body.wordCount,
    });

    const saved = await deps.summaryRepository.create({
      userId: user.id,
      ...aiResult.data,
    });

    await usageService.recordUsage({
      userId: user.id,
      provider: aiResult.provider,
      modelName: aiResult.modelName,
      tokensIn: aiResult.usage.tokensIn,
      tokensOut: aiResult.usage.tokensOut,
    });

    return NextResponse.json({ summary: saved }, { status: 201 });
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
    if (error instanceof DocumentValidationError || error instanceof z.ZodError) {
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
    return NextResponse.json(
      { error: "Summarization failed." },
      { status: 500 }
    );
  }
}
