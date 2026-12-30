import { AI_CONFIG } from "@/lib/ai/config/ai-config";
import { OpenAICompatibleProvider } from "@/lib/ai/providers/openai-compatible.provider";
import type { AIProviderAdapter, AIProviderName } from "@/lib/ai/types";

const providers: Record<AIProviderName, AIProviderAdapter> = {
  groq: new OpenAICompatibleProvider("groq"),
  openrouter: new OpenAICompatibleProvider("openrouter"),
  "openai-compatible": new OpenAICompatibleProvider("openai-compatible"),
};

/**
 * Returns the requested AI provider adapter, defaulting to Groq (`openai/gpt-oss-120b`).
 */
export function getAIProvider(
  name: AIProviderName = AI_CONFIG.defaultProvider
): AIProviderAdapter {
  return providers[name] ?? providers.groq;
}

export function listProviderAvailability(): Array<{
  name: AIProviderName;
  available: boolean;
}> {
  return (Object.keys(providers) as AIProviderName[]).map((name) => ({
    name,
    available: providers[name].isAvailable(),
  }));
}
