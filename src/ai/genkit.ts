import {genkit} from 'genkit';
import {googleAI} from '@genkit-ai/googleai';

export function getAi() {
  return genkit({
    plugins: [googleAI()],
    model: 'googleai/gemini-2.5-flash',
    embedder: 'googleai/text-embedding-004',
  });
}

export const ai = getAi();
