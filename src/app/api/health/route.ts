import { NextResponse } from "next/server";
import {
  AI_CONFIG,
  getActiveEmbeddingDimensions,
  getActiveEmbeddingModel,
  getDefaultChatModel,
} from "@/lib/ai/config/ai-config";
import { getEmbeddingProvider } from "@/lib/ai/embeddings/embedding-provider";
import { NomicLocalEmbeddingProvider } from "@/lib/ai/embeddings/nomic-local.provider";
import { listProviderAvailability } from "@/lib/ai/providers/registry";
import { getPrismaClient } from "@/lib/db/prisma";
import { isInngestConfigured } from "@/lib/jobs/inngest-client";
import { isUpstashConfigured } from "@/lib/services/rate-limiter";

export async function GET() {
  let databaseOk = false;
  try {
    const prisma = getPrismaClient();
    await prisma.$queryRawUnsafe("SELECT 1");
    databaseOk = true;
  } catch {
    databaseOk = false;
  }

  const aiProviders = listProviderAvailability();
  const textProvider = AI_CONFIG.defaultProvider;
  const textAvailable = Boolean(
    aiProviders.find((p) => p.name === textProvider)?.available
  );

  const activeEmbProvider = AI_CONFIG.embedding.activeProvider;
  const embedder = getEmbeddingProvider();
  const embConfigured = embedder.isAvailable();
  const nomicState =
    embedder instanceof NomicLocalEmbeddingProvider
      ? embedder.getInitializationState()
      : null;

  const inferenceReady = nomicState?.state === "ready";
  const allHealthy = databaseOk && textAvailable && embConfigured;

  return NextResponse.json(
    {
      status: allHealthy ? "ok" : "degraded",
      database: databaseOk ? "connected" : "unavailable",
      aiProviders,
      capabilities: {
        textGeneration: {
          provider: textProvider,
          model: getDefaultChatModel(textProvider),
          available: textAvailable,
        },
        embeddings: {
          provider: activeEmbProvider,
          model: getActiveEmbeddingModel(),
          dimensions: getActiveEmbeddingDimensions(),
          configured: embConfigured,
          initializationState: nomicState?.state ?? "unconfigured",
          inferenceReady,
        },
      },
      integrations: {
        inngest: isInngestConfigured(),
        upstashRedis: isUpstashConfigured(),
      },
      timestamp: new Date().toISOString(),
    },
    { status: allHealthy ? 200 : 503 }
  );
}
