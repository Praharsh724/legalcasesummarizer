import { getActiveEmbeddingDimensions } from "@/lib/ai/config/ai-config";
import {
  getEmbeddingProvider,
  type EmbeddingProvider,
} from "@/lib/ai/embeddings/embedding-provider";
import type {
  DocumentChunkRecord,
  DocumentChunkRepository,
} from "@/lib/repositories/types";

export function validateEmbeddingVector(
  vector: number[],
  expectedDims: number = getActiveEmbeddingDimensions()
): void {
  if (!Array.isArray(vector) || vector.length !== expectedDims) {
    throw new Error(
      `Invalid embedding vector length: expected ${expectedDims}, got ${vector?.length ?? 0}.`
    );
  }
  for (const val of vector) {
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error("Embedding vector contains non-finite numeric values.");
    }
  }
}

/**
 * Generates and persists 768-d embeddings for PENDING/FAILED chunks in batches,
 * skipping chunks that are already READY to prevent duplicate work.
 */
export async function generateAndPersistChunkEmbeddings(params: {
  chunks: DocumentChunkRecord[];
  userId: string;
  chunkRepository: DocumentChunkRepository;
  batchSize?: number;
  embeddingProvider?: EmbeddingProvider;
}): Promise<{ embedded: number; skipped: number; failed: number }> {
  const pending = params.chunks.filter((c) => c.embeddingStatus !== "READY");
  const skipped = params.chunks.length - pending.length;

  if (pending.length === 0) {
    return { embedded: 0, skipped, failed: 0 };
  }

  const embedder = params.embeddingProvider ?? getEmbeddingProvider();
  const batchSize = Math.max(1, Math.min(params.batchSize ?? 16, 100));
  let embedded = 0;
  let failed = 0;

  for (let i = 0; i < pending.length; i += batchSize) {
    const batch = pending.slice(i, i + batchSize);
    try {
      const vectors = await embedder.embedDocuments(batch.map((c) => c.content));
      const batchItems = batch.map((chunk, j) => {
        const vec = vectors[j]!;
        validateEmbeddingVector(vec, embedder.dimensions);
        return {
          chunkId: chunk.id,
          embedding: vec,
          embeddingModel: embedder.modelName,
          embeddingDimensions: embedder.dimensions,
        };
      });

      if (params.chunkRepository.updateChunkEmbeddingsBatchForUser) {
        await params.chunkRepository.updateChunkEmbeddingsBatchForUser({
          userId: params.userId,
          items: batchItems,
          batchSize: batchItems.length,
        });
        embedded += batchItems.length;
      } else {
        for (const item of batchItems) {
          await params.chunkRepository.updateChunkEmbedding({
            chunkId: item.chunkId,
            userId: params.userId,
            embedding: item.embedding,
            embeddingModel: item.embeddingModel,
            embeddingDimensions: item.embeddingDimensions,
          });
          embedded += 1;
        }
      }
    } catch {
      for (const chunk of batch) {
        await params.chunkRepository.markChunkEmbeddingFailed(
          chunk.id,
          params.userId
        );
        failed += 1;
      }
    }
  }

  return { embedded, skipped, failed };
}
