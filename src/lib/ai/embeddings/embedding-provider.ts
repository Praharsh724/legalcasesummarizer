import type { EmbeddingProviderName } from "@/lib/ai/config/ai-config";
import { NomicLocalEmbeddingProvider } from "@/lib/ai/embeddings/nomic-local.provider";

export type EmbeddingTaskType = "document" | "query";

export interface EmbeddingProvider {
  readonly name: EmbeddingProviderName;
  readonly modelName: string;
  readonly dimensions: number;
  isAvailable(): boolean;
  embedDocument(text: string): Promise<number[]>;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

let nomicSingleton: NomicLocalEmbeddingProvider | null = null;

export function getEmbeddingProvider(): EmbeddingProvider {
  if (!nomicSingleton) {
    nomicSingleton = new NomicLocalEmbeddingProvider();
  }
  return nomicSingleton;
}
