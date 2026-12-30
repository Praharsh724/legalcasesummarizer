import {
  getEmbeddingProvider,
  type EmbeddingProvider,
} from "@/lib/ai/embeddings/embedding-provider";
import { validateEmbeddingVector } from "@/lib/ai/embeddings/embedding.service";
import type {
  DocumentChunkRepository,
  SimilarChunkMatch,
} from "@/lib/repositories/types";

export interface RagRetrievalOptions {
  userId: string;
  query: string;
  topK?: number;
  minSimilarity?: number;
  documentIds?: string[];
  chunkRepository: DocumentChunkRepository;
  embeddingProvider?: EmbeddingProvider;
}

/**
 * Retrieves top-K relevant, user-scoped document passages via pgvector cosine
 * similarity, deduplicating identical chunks and preserving page citations.
 */
export async function retrieveRelevantPassages(
  options: RagRetrievalOptions
): Promise<SimilarChunkMatch[]> {
  const cleanQuery = options.query.trim();
  if (!cleanQuery) {
    throw new Error("Search query must not be empty.");
  }

  const embedder = options.embeddingProvider ?? getEmbeddingProvider();
  const queryVector = await embedder.embedQuery(cleanQuery);
  validateEmbeddingVector(queryVector, embedder.dimensions);

  const matches = await options.chunkRepository.similaritySearch({
    userId: options.userId,
    queryEmbedding: queryVector,
    embeddingModel: embedder.modelName,
    topK: options.topK ?? 5,
    minSimilarity: options.minSimilarity ?? 0.35,
    documentIds: options.documentIds,
  });

  // Deduplicate by chunkId while preserving similarity order
  const seen = new Set<string>();
  return matches.filter((m) => {
    if (seen.has(m.chunkId)) return false;
    seen.add(m.chunkId);
    return true;
  });
}
