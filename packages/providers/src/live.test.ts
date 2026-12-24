// One live smoke test per provider (T3.4 Accept, D-118), skipped by default. Enable one with
// WEIR_LIVE_<PROVIDER>=1 and WEIR_LIVE_<PROVIDER>_KEY; WEIR_LIVE_<PROVIDER>_MODEL picks
// the model (default below). Azure also needs WEIR_LIVE_AZURE_ENDPOINT and names its chat
// deployment in WEIR_LIVE_AZURE_MODEL (default gpt-5). Each test makes one short completion
// with a contract tool on offer and checks the normalised answer; it costs a fraction of a penny.
// Turbo does not pass WEIR_LIVE_* through, so run it directly:
//   WEIR_LIVE_OPENAI=1 WEIR_LIVE_OPENAI_KEY=... pnpm --filter @weir/providers exec vitest run src/live.test.ts

import { PROVIDER_IDS, type ProviderId } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { createModelAdapter } from './adapters';
import { SEEDED_PRICES } from './fixtures/price-list';
import { EARLY_CHECKIN } from './fixtures/wire/inputs';
import { priceBookFrom } from './pricing';

const DEFAULT_MODEL: Readonly<Record<ProviderId, string>> = {
  anthropic: 'claude-haiku-5-5',
  openai: 'gpt-5-mini',
  google: 'gemini-2.5-flash',
  mistral: 'mistral-small-latest',
  azure: 'gpt-5',
};

describe.each(PROVIDER_IDS)('%s adapter (live)', (provider) => {
  const name = provider.toUpperCase();
  const key = process.env[`WEIR_LIVE_${name}_KEY`];
  const enabled = process.env[`WEIR_LIVE_${name}`] === '1' && Boolean(key);
  const model = process.env[`WEIR_LIVE_${name}_MODEL`] || DEFAULT_MODEL[provider];

  it.skipIf(!enabled)(
    'completes, offers a contract tool and reports usage',
    async () => {
      const endpoint = process.env.WEIR_LIVE_AZURE_ENDPOINT;
      const adapter = createModelAdapter(provider, {
        apiKey: String(key),
        prices: priceBookFrom(SEEDED_PRICES),
        ...(endpoint ? { endpoint } : {}),
      });
      const result = await adapter.complete({
        model,
        system:
          'You are a hotel guest assistant. Use the tool when a guest asks to check in early.',
        messages: [
          {
            role: 'user',
            content: 'Please request an early check-in at 10:00 for booking NQG-1042.',
          },
        ],
        tools: [EARLY_CHECKIN],
        temperature: 0,
        maxTokens: 1024,
        signal: AbortSignal.timeout(60_000),
      });
      expect(result.usage.in).toBeGreaterThan(0);
      expect(result.usage.out).toBeGreaterThan(0);
      expect(Boolean(result.text) || Boolean(result.toolCalls?.length)).toBe(true);
      for (const call of result.toolCalls ?? []) expect(call.name).toBe(EARLY_CHECKIN.name);
    },
    90_000,
  );
});
