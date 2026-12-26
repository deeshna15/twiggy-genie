import 'dotenv/config';
import { generateText, tool } from 'ai';
import { z } from 'zod';
import { getPrimaryModel, hasAnyConfiguredLlmKey } from './src/agent/model.js';

if (!hasAnyConfiguredLlmKey()) {
  console.error(
    'No API key found in .env. Add GOOGLE_GENERATIVE_AI_API_KEY (or GROQ_API_KEY) and run again.',
  );
  process.exit(1);
}

const { provider, modelId, model } = getPrimaryModel();
console.log(`Testing ${provider} / ${modelId}...`);

const result = await generateText({
  model,
  maxRetries: 1,
  abortSignal: AbortSignal.timeout(20_000),
  prompt: 'Find me spicy vegetarian food under 300 rupees in Bengaluru.',
  tools: {
    search_restaurants: tool({
      description: 'Search restaurants by city and dietary filters',
      inputSchema: z.object({
        city: z.string(),
        veg_only: z.boolean().optional(),
        max_price: z.number().optional(),
        min_spice: z.number().optional(),
      }),
      execute: async (args) => ({ matched: 2, args }),
    }),
  },
});

console.log(
  'Tool calls:',
  JSON.stringify(
    result.toolCalls.map((tc) => ({ tool: tc.toolName, input: tc.input })),
    null,
    2,
  ),
);
console.log('Reply:', result.text || '(tool call requested — smoke test passed!)');
