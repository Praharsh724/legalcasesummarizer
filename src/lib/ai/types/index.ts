import type { z } from "zod";
import type { ProcessingStage } from "@/lib/ai/telemetry/groq-usage-tracker";

export type AIProviderName = "groq" | "openrouter" | "openai-compatible";

export interface TokenUsage {
  tokensIn: number;
  tokensOut: number;
  source?: "provider" | "missing";
}

export interface AIRequestTelemetry {
  operationId?: string;
  userId?: string | null;
  documentId?: string | null;
  processingStage?: ProcessingStage;
}

export interface AIRequestOptions {
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  timeoutMs?: number;
  maxRetries?: number;
  modelName?: string;
  telemetry?: AIRequestTelemetry;
}

export interface StructuredGenerationResult<T> {
  data: T;
  provider: AIProviderName;
  modelName: string;
  usage: TokenUsage;
  durationMs: number;
}

export interface EmbeddingGenerationResult {
  embeddings: number[][];
  provider: AIProviderName;
  modelName: string;
  dimensions: number;
  durationMs: number;
}

export interface AIProviderAdapter {
  readonly name: AIProviderName;
  isAvailable(): boolean;
  generateStructured<TSchema extends z.ZodTypeAny>(params: {
    systemPrompt: string;
    userPrompt: string;
    schema: TSchema;
    options?: AIRequestOptions;
  }): Promise<StructuredGenerationResult<z.infer<TSchema>>>;
  embedTexts?(texts: string[]): Promise<EmbeddingGenerationResult>;
}
