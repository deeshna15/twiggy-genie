import { google } from '@ai-sdk/google';
import { groq } from '@ai-sdk/groq';
import type { LanguageModel } from 'ai';

export type ProviderName = 'google' | 'groq';

export interface ResolvedModel {
  provider: ProviderName;
  modelId: string;
  model: LanguageModel;
}

function buildModel(provider: ProviderName, modelId: string): LanguageModel {
  if (provider === 'groq') {
    if (!process.env.GROQ_API_KEY) {
      throw new Error('Missing GROQ_API_KEY in environment (.env).');
    }
    return groq(modelId);
  }

  if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
    throw new Error('Missing GOOGLE_GENERATIVE_AI_API_KEY in environment (.env).');
  }
  return google(modelId);
}

export function getPrimaryModel(): ResolvedModel {
  const rawProvider = (process.env.LLM_PROVIDER ?? 'google').trim().toLowerCase();
  const provider: ProviderName = rawProvider === 'groq' ? 'groq' : 'google';
  const modelId =
    process.env.LLM_MODEL?.trim() ||
    (provider === 'groq' ? 'openai/gpt-oss-120b' : 'gemini-3.5-flash-lite');
  return { provider, modelId, model: buildModel(provider, modelId) };
}

export function getFallbackModel(): ResolvedModel | null {
  const rawProvider = process.env.LLM_FALLBACK_PROVIDER?.trim().toLowerCase();
  const modelId = process.env.LLM_FALLBACK_MODEL?.trim();
  if (!rawProvider || !modelId) return null;

  const provider: ProviderName = rawProvider === 'groq' ? 'groq' : 'google';
  if (provider === 'groq' && !process.env.GROQ_API_KEY) return null;
  if (provider === 'google' && !process.env.GOOGLE_GENERATIVE_AI_API_KEY) return null;

  return { provider, modelId, model: buildModel(provider, modelId) };
}

export function hasAnyConfiguredLlmKey(): boolean {
  return Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GROQ_API_KEY);
}
