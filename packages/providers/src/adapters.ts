// Building adapters (D-118). The engine opens the organisation's key with `storedProviderKeys()`
// (D-117) and builds an adapter per call site with it; the factory from the environment gives the
// deterministic fakes instead when WEIR_MODEL_PROVIDERS=fake (never in production).

import type { ProviderId } from '@weir/schemas';
import type { CompletionRequest, ModelAdapter } from './adapter';
import { anthropicAdapter } from './anthropic';
import { azureAdapter } from './azure';
import type { AdapterOptions } from './base';
import { type FakeAdapterOptions, fakeModelAdapter, modelProviderMode } from './fake';
import { guestDeskReply, guestDeskStepAnswer } from './fake-guest-desk';
import { googleAdapter } from './google';
import { mistralAdapter } from './mistral';
import { openaiAdapter } from './openai';

/** The live adapter for `provider`. */
export function createModelAdapter(provider: ProviderId, options: AdapterOptions): ModelAdapter {
  switch (provider) {
    case 'anthropic':
      return anthropicAdapter(options);
    case 'openai':
      return openaiAdapter(options);
    case 'google':
      return googleAdapter(options);
    case 'mistral':
      return mistralAdapter(options);
    case 'azure':
      return azureAdapter(options);
  }
}

export type ModelAdapterFactory = (provider: ProviderId, options: AdapterOptions) => ModelAdapter;

/** Wait between the fake guest desk's streamed pieces, so a demo reply is seen being written. */
const FAKE_DEMO_STREAM_DELAY_MS = 30;

/**
 * Live adapters, or fakes sharing `fake` (script and call log) when WEIR_MODEL_PROVIDERS=fake
 * (refused when NODE_ENV=production). Without a script, turn prompts are answered by the guest
 * desk fake (fake-guest-desk.ts, D-124).
 */
export function modelAdapterFactoryFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fake: Omit<FakeAdapterOptions, 'prices'> = {},
): ModelAdapterFactory {
  if (modelProviderMode(env) === 'live') return createModelAdapter;
  return (provider, options) => {
    const shared = { ...fake, ...(options.prices ? { prices: options.prices } : {}) };
    const adapter = fakeModelAdapter(provider, shared);
    // A test's script wins; otherwise turns and agent steps get the guest desk's answers (D-124,
    // D-125, D-126).
    if (fake.script) return adapter;
    const guestDesk = (request: CompletionRequest) =>
      fakeModelAdapter(provider, {
        // D-271: offline demos see a reply being written rather than arriving at once.
        streamDelayMs: FAKE_DEMO_STREAM_DELAY_MS,
        ...shared,
        script: [request.responseSchema ? guestDeskStepAnswer : guestDeskReply],
      });
    return {
      ...adapter,
      complete: (request) => guestDesk(request).complete(request),
      stream: (request, handlers) => {
        const desk = guestDesk(request);
        return desk.stream ? desk.stream(request, handlers) : desk.complete(request);
      },
    };
  };
}
