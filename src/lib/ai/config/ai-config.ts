import type { AIProviderName } from "@/lib/ai/types";

export type EmbeddingProviderName = "nomic-local";

const envSectionMaxTokens = Number(
  process.env.GROQ_SECTION_MAX_COMPLETION_TOKENS
);
const envSectionReasoningEffort = process.env.GROQ_SECTION_REASONING_EFFORT?.trim();
const sectionReasoningEffort: "low" | "medium" | "high" =
  envSectionReasoningEffort === "medium" || envSectionReasoningEffort === "high"
    ? envSectionReasoningEffort
    : "low";

export const AI_CONFIG = {
  defaultProvider: "groq" as AIProviderName,
  embedding: {
    activeProvider: "nomic-local" as EmbeddingProviderName,
    nomic: {
      modelId: "nomic-ai/nomic-embed-text-v1.5",
      dimensions: 768,
      dtype: "q8" as const,
      cacheDir: process.env.HF_CACHE_DIR?.trim() || undefined,
      documentPrefix: "search_document: ",
      queryPrefix: "search_query: ",
    },
  },
  groq: {
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: process.env.GROQ_MODEL?.trim() || "openai/gpt-oss-120b",
    temperature: 0.2,
    maxOutputTokens: 4096,
    sectionAnalysisMaxOutputTokens:
      Number.isFinite(envSectionMaxTokens) && envSectionMaxTokens >= 512
        ? envSectionMaxTokens
        : 4096,
    sectionAnalysisReasoningEffort: sectionReasoningEffort,
    timeoutMs: 60_000,
    maxRetries: 2,
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "google/gemini-2.5-flash",
  },
} as const;

export function getDefaultChatModel(
  provider: AIProviderName = AI_CONFIG.defaultProvider
): string {
  switch (provider) {
    case "groq":
      return AI_CONFIG.groq.defaultModel;
    case "openrouter":
      return AI_CONFIG.openrouter.defaultModel;
    case "openai-compatible":
      return process.env.OPENAI_COMPATIBLE_MODEL || "gpt-4o-mini";
  }
}

export function getActiveEmbeddingModel(): string {
  return AI_CONFIG.embedding.nomic.modelId;
}

export function getActiveEmbeddingDimensions(): number {
  return AI_CONFIG.embedding.nomic.dimensions;
}

export function getProviderApiKey(provider: AIProviderName): string | null {
  if (typeof window !== "undefined") {
    throw new Error("AI provider API keys must only be accessed on the server.");
  }

  switch (provider) {
    case "groq":
      return process.env.GROQ_API_KEY || null;
    case "openrouter":
      return process.env.OPENROUTER_API_KEY || null;
    case "openai-compatible":
      return process.env.OPENAI_COMPATIBLE_API_KEY || process.env.OPENAI_API_KEY || null;
  }
}

export function isProviderConfigured(provider: AIProviderName): boolean {
  const key = getProviderApiKey(provider);
  return Boolean(key && key.trim() !== "");
}
