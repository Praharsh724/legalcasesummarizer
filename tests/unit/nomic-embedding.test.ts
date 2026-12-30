import { describe, expect, it, vi } from "vitest";
import { AI_CONFIG, getActiveEmbeddingModel } from "@/lib/ai/config/ai-config";
import { getEmbeddingProvider } from "@/lib/ai/embeddings/embedding-provider";
import {
  NomicLocalEmbeddingProvider,
  applyNomicTaskPrefix,
  normalizeAndValidateEmbedding,
} from "@/lib/ai/embeddings/nomic-local.provider";
import { retrieveHybridLegalContext } from "@/lib/ai/retrieval/hybrid-retrieval.service";
import { retrieveRelevantPassages } from "@/lib/ai/retrieval/rag-retrieval.service";
import type { DocumentChunkRepository } from "@/lib/repositories/types";

function makeUnitVec(seed = 1): number[] {
  const arr = Array.from({ length: 768 }, (_, i) => (i === 0 ? seed : i === 1 ? 0.5 : 0));
  const norm = Math.sqrt(arr.reduce((s, v) => s + v * v, 0));
  return arr.map((v) => v / norm);
}

describe("Phase 3.1 — Local Nomic Embedding Provider", () => {
  it("configures nomic-ai/nomic-embed-text-v1.5 (768-d) as the sole embedding provider", () => {
    expect(AI_CONFIG.embedding.activeProvider).toBe("nomic-local");
    expect(getActiveEmbeddingModel()).toBe("nomic-ai/nomic-embed-text-v1.5");
    expect(getEmbeddingProvider()).toBeInstanceOf(
      NomicLocalEmbeddingProvider
    );
    expect(getEmbeddingProvider()).toBeInstanceOf(NomicLocalEmbeddingProvider);
    expect(getEmbeddingProvider().dimensions).toBe(768);
  });

  it("applies task prefixes correctly without duplication", () => {
    expect(applyNomicTaskPrefix("Court judgment text", "document")).toBe(
      "search_document: Court judgment text"
    );
    expect(
      applyNomicTaskPrefix("search_document: Court judgment text", "document")
    ).toBe("search_document: Court judgment text");

    expect(applyNomicTaskPrefix("What was the holding?", "query")).toBe(
      "search_query: What was the holding?"
    );
    expect(
      applyNomicTaskPrefix("search_query: What was the holding?", "query")
    ).toBe("search_query: What was the holding?");

    // Never leaves search_document: on a query
    expect(
      applyNomicTaskPrefix("search_document: What was the holding?", "query")
    ).toBe("search_query: What was the holding?");
  });

  it("validates 768 dimensions, rejects non-finite values, and L2-normalizes vectors", () => {
    const unnormalized = Array.from({ length: 768 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));
    const normalized = normalizeAndValidateEmbedding(unnormalized, 768);
    expect(normalized).toHaveLength(768);
    const norm = Math.sqrt(normalized.reduce((s, v) => s + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);
    expect(normalized[0]).toBeCloseTo(0.6, 5);
    expect(normalized[1]).toBeCloseTo(0.8, 5);

    expect(() => normalizeAndValidateEmbedding([1, 2, 3], 768)).toThrow(
      /dimension mismatch/i
    );
    const withNaN = makeUnitVec();
    withNaN[10] = Number.NaN;
    expect(() => normalizeAndValidateEmbedding(withNaN, 768)).toThrow(
      /non-finite/i
    );
  });

  it("initializes lazily as a singleton across concurrent requests", async () => {
    const loaderCalls = vi.fn();
    const extractorCalls: string[][] = [];

    const provider = new NomicLocalEmbeddingProvider({
      pipelineLoader: async () => {
        loaderCalls();
        await new Promise((r) => setTimeout(r, 20));
        return async (inputs) => {
          const list = Array.isArray(inputs) ? inputs : [inputs];
          extractorCalls.push(list);
          return {
            tolist: () => list.map(() => makeUnitVec()),
          };
        };
      },
    });

    expect(provider.getInitializationState().state).toBe("uninitialized");

    const [v1, v2, batch] = await Promise.all([
      provider.embedQuery("Who won the appeal?"),
      provider.embedDocument("Appellant filed on 12 May."),
      provider.embedDocuments(["Para 1.", "Para 2."]),
    ]);

    expect(loaderCalls).toHaveBeenCalledTimes(1);
    expect(provider.getInitializationState().state).toBe("ready");
    expect(v1).toHaveLength(768);
    expect(v2).toHaveLength(768);
    expect(batch).toHaveLength(2);

    const allInputs = extractorCalls.flat();
    expect(allInputs).toContain("search_query: Who won the appeal?");
    expect(allInputs).toContain("search_document: Appellant filed on 12 May.");
    expect(allInputs).toContain("search_document: Para 1.");
    expect(allInputs).toContain("search_document: Para 2.");
  });

  it("handles initialization and inference failures explicitly", async () => {
    const failingInit = new NomicLocalEmbeddingProvider({
      pipelineLoader: async () => {
        throw new Error("ONNX file corrupt");
      },
    });

    await expect(failingInit.embedQuery("test")).rejects.toThrow(
      /Failed to initialize local embedding model/i
    );
    expect(failingInit.getInitializationState().state).toBe("error");
    expect(failingInit.isAvailable()).toBe(false);

    const failingInfer = new NomicLocalEmbeddingProvider({
      pipelineLoader: async () => async () => {
        throw new Error("OOM during inference");
      },
    });
    await expect(failingInfer.embedDocument("confidential text")).rejects.toThrow(
      /Nomic local embedding inference failed/i
    );
  });

  it("passes active embeddingModel and userId to similaritySearch in RAG and Hybrid retrieval", async () => {
    const mockProvider = new NomicLocalEmbeddingProvider({
      pipelineLoader: async () => async () => ({
        tolist: () => [makeUnitVec()],
      }),
    });

    const similaritySearch = vi.fn().mockResolvedValue([]);
    const chunkRepo = {
      similaritySearch,
    } as unknown as DocumentChunkRepository;

    await retrieveRelevantPassages({
      userId: "user-123",
      query: "What is the limitation period?",
      chunkRepository: chunkRepo,
      embeddingProvider: mockProvider,
    });

    expect(similaritySearch).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-123",
        embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      })
    );

    similaritySearch.mockClear();

    await retrieveHybridLegalContext({
      userId: "user-456",
      question: "What did the Court hold on damages?",
      chunkRepository: chunkRepo,
      embeddingProvider: mockProvider,
    });

    expect(similaritySearch).toHaveBeenCalledTimes(2);
    for (const call of similaritySearch.mock.calls) {
      expect(call[0]).toMatchObject({
        userId: "user-456",
        embeddingModel: "nomic-ai/nomic-embed-text-v1.5",
      });
    }
  });
});
