import { AI_CONFIG } from "@/lib/ai/config/ai-config";
import type {
  EmbeddingProvider,
  EmbeddingTaskType,
} from "@/lib/ai/embeddings/embedding-provider";

export type NomicInitializationState =
  | "uninitialized"
  | "initializing"
  | "ready"
  | "error";

type FeatureExtractionPipeline = (
  inputs: string | string[],
  options: { pooling: "mean"; normalize: boolean }
) => Promise<{ tolist?: () => number[][]; data?: ArrayLike<number>; dims?: number[] }>;

export interface NomicLocalProviderOptions {
  modelId?: string;
  dimensions?: number;
  dtype?: "q8" | "fp32" | "fp16";
  cacheDir?: string;
  pipelineLoader?: () => Promise<FeatureExtractionPipeline>;
}

/**
 * Applies Nomic v1.5 task prefixes without duplicating them.
 */
export function applyNomicTaskPrefix(
  text: string,
  taskType: EmbeddingTaskType
): string {
  const trimmed = text.trim();
  const docPrefix = AI_CONFIG.embedding.nomic.documentPrefix;
  const queryPrefix = AI_CONFIG.embedding.nomic.queryPrefix;

  if (taskType === "document") {
    if (trimmed.startsWith(docPrefix)) return trimmed;
    if (trimmed.startsWith(queryPrefix)) {
      return `${docPrefix}${trimmed.slice(queryPrefix.length).trimStart()}`;
    }
    return `${docPrefix}${trimmed}`;
  }

  if (trimmed.startsWith(queryPrefix)) return trimmed;
  if (trimmed.startsWith(docPrefix)) {
    return `${queryPrefix}${trimmed.slice(docPrefix.length).trimStart()}`;
  }
  return `${queryPrefix}${trimmed}`;
}

/**
 * L2-normalizes a vector and validates exact dimension count & finite values.
 */
export function normalizeAndValidateEmbedding(
  vector: number[],
  expectedDims: number
): number[] {
  if (!Array.isArray(vector) || vector.length !== expectedDims) {
    throw new Error(
      `Nomic embedding dimension mismatch: expected ${expectedDims}, got ${vector?.length ?? 0}.`
    );
  }

  let sumSquares = 0;
  for (const val of vector) {
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error("Nomic embedding vector contains non-finite values.");
    }
    sumSquares += val * val;
  }

  if (sumSquares === 0) {
    throw new Error("Nomic embedding vector has zero norm.");
  }

  const norm = Math.sqrt(sumSquares);
  if (Math.abs(norm - 1) <= 1e-5) {
    return vector;
  }
  return vector.map((v) => v / norm);
}

/**
 * Local ONNX embedding provider using `Xenova/nomic-embed-text-v1.5` (768-d)
 * via `@huggingface/transformers`. Lazily initialized as a singleton.
 */
export class NomicLocalEmbeddingProvider implements EmbeddingProvider {
  public readonly name = "nomic-local" as const;
  public readonly modelName: string;
  public readonly dimensions: number;
  private readonly dtype: "q8" | "fp32" | "fp16";
  private readonly cacheDir?: string;
  private readonly customLoader?: () => Promise<FeatureExtractionPipeline>;

  private extractor: FeatureExtractionPipeline | null = null;
  private initPromise: Promise<FeatureExtractionPipeline> | null = null;
  private initState: NomicInitializationState = "uninitialized";
  private lastInitError: string | null = null;

  constructor(options: NomicLocalProviderOptions = {}) {
    this.modelName = options.modelId ?? AI_CONFIG.embedding.nomic.modelId;
    this.dimensions = options.dimensions ?? AI_CONFIG.embedding.nomic.dimensions;
    this.dtype = options.dtype ?? AI_CONFIG.embedding.nomic.dtype;
    this.cacheDir = options.cacheDir ?? AI_CONFIG.embedding.nomic.cacheDir;
    this.customLoader = options.pipelineLoader;
  }

  isAvailable(): boolean {
    if (typeof window !== "undefined") return false;
    return this.initState !== "error";
  }

  getInitializationState(): {
    state: NomicInitializationState;
    lastError: string | null;
  } {
    return {
      state: this.initState,
      lastError: this.lastInitError,
    };
  }

  private async getExtractor(): Promise<FeatureExtractionPipeline> {
    if (typeof window !== "undefined") {
      throw new Error("NomicLocalEmbeddingProvider can only run on the server.");
    }

    if (this.extractor) {
      return this.extractor;
    }

    if (!this.initPromise) {
      this.initState = "initializing";
      this.lastInitError = null;

      this.initPromise = (async () => {
        try {
          if (this.customLoader) {
            const loaded = await this.customLoader();
            this.extractor = loaded;
            this.initState = "ready";
            return loaded;
          }

          const transformers = await import("@huggingface/transformers");
          if (this.cacheDir) {
            transformers.env.cacheDir = this.cacheDir;
          }
          transformers.env.allowLocalModels = true;

          const pipe = await transformers.pipeline(
            "feature-extraction",
            this.modelName,
            { dtype: this.dtype }
          );
          this.extractor = pipe as unknown as FeatureExtractionPipeline;
          this.initState = "ready";
          return this.extractor;
        } catch (err) {
          this.initState = "error";
          this.lastInitError =
            err instanceof Error ? err.message : "Failed to initialize Nomic model.";
          this.initPromise = null;
          throw new Error(
            `Failed to initialize local embedding model "${this.modelName}": ${this.lastInitError}`
          );
        }
      })();
    }

    return this.initPromise;
  }

  private async runInference(prefixedTexts: string[]): Promise<number[][]> {
    if (prefixedTexts.length === 0) return [];

    const extractor = await this.getExtractor();
    try {
      const output = await extractor(
        prefixedTexts.length === 1 ? prefixedTexts[0]! : prefixedTexts,
        { pooling: "mean", normalize: true }
      );

      let rawVectors: number[][];
      if (typeof output.tolist === "function") {
        const list = output.tolist();
        rawVectors = Array.isArray(list[0])
          ? (list as number[][])
          : [list as unknown as number[]];
      } else if (output.data && output.dims && output.dims.length >= 2) {
        const flat = Array.from(output.data);
        const batchCount = output.dims[0]!;
        const dim = output.dims[1]!;
        rawVectors = [];
        for (let i = 0; i < batchCount; i += 1) {
          rawVectors.push(flat.slice(i * dim, (i + 1) * dim));
        }
      } else {
        throw new Error("Unexpected tensor output shape from ONNX extractor.");
      }

      if (rawVectors.length !== prefixedTexts.length) {
        throw new Error(
          `Expected ${prefixedTexts.length} embedding vectors, received ${rawVectors.length}.`
        );
      }

      return rawVectors.map((vec) =>
        normalizeAndValidateEmbedding(vec, this.dimensions)
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Nomic local embedding inference failed: ${msg}`);
    }
  }

  async embedDocument(text: string): Promise<number[]> {
    const vectors = await this.embedDocuments([text]);
    return vectors[0]!;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const prefixed = texts.map((t) => applyNomicTaskPrefix(t, "document"));
    return this.runInference(prefixed);
  }

  async embedQuery(text: string): Promise<number[]> {
    const prefixed = applyNomicTaskPrefix(text, "query");
    const vectors = await this.runInference([prefixed]);
    return vectors[0]!;
  }
}
