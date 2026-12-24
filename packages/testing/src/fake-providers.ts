// The scripted fake model adapters (D-117, D-118) for integration and E2E tests: deterministic test
// calls (a key containing `invalid` is refused, `unavailable` fails as overloaded), `complete`
// answers taken from a script, deterministic embeddings, and costs from a price book. The
// implementation lives in @weir/providers so the console and engine can select it with
// WEIR_MODEL_PROVIDERS=fake outside production; this module adds the scripting helpers.

import {
  type CompletionResult,
  type FakeAdapterCall,
  type FakeCompletion,
  fakeModelAdapters,
  type ModelAdapter,
  ModelProviderError,
  type PriceBook,
  type ProviderErrorKind,
} from '@weir/providers';
import type { ProviderId } from '@weir/schemas';

export interface ScriptedProviders {
  /** One fake adapter per provider; pass it where a `ProviderKeyTesters` or adapter set is needed. */
  adapters: Readonly<Record<ProviderId, ModelAdapter>>;
  /** Every call in order, without keys or text. */
  calls: FakeAdapterCall[];
  /** The remaining script; push more answers mid-test. */
  script: FakeCompletion[];
}

export interface ScriptedProvidersOptions {
  /** Prices for costs (e.g. `priceBookFrom(await listPricedModels())`); default: costs are null. */
  prices?: PriceBook;
  /** Default embedding size. Default 1536 (`knowledge_chunks.embedding`). */
  embeddingDimensions?: number;
}

/** Fake adapters for every provider, sharing one completion script and one call log. */
export function scriptedProviders(
  script: FakeCompletion[] = [],
  options: ScriptedProvidersOptions = {},
): ScriptedProviders {
  const calls: FakeAdapterCall[] = [];
  return {
    adapters: fakeModelAdapters({
      script,
      calls,
      ...(options.prices ? { prices: options.prices } : {}),
      ...(options.embeddingDimensions ? { embeddingDimensions: options.embeddingDimensions } : {}),
    }),
    calls,
    script,
  };
}

type Usage = CompletionResult['usage'];
const DEFAULT_USAGE: Usage = { in: 120, out: 40 };

/** A plain text answer. */
export const textReply = (text: string, usage: Usage = DEFAULT_USAGE): CompletionResult => ({
  text,
  usage,
  finish: 'stop',
  raw: { fake: true },
});

/** A call to one contract (by its dotted name), optionally with a line of text before it. */
export const toolCallReply = (
  contract: string,
  args: unknown,
  options: { text?: string; usage?: Usage } = {},
): CompletionResult => ({
  ...(options.text ? { text: options.text } : {}),
  toolCalls: [{ name: contract, args }],
  usage: options.usage ?? DEFAULT_USAGE,
  finish: 'tool_calls',
  raw: { fake: true },
});

/** A structured answer, as an agent step with a response schema receives it. */
export const jsonReply = (value: unknown, usage: Usage = DEFAULT_USAGE): CompletionResult => ({
  text: JSON.stringify(value),
  json: value,
  usage,
  finish: 'stop',
  raw: { fake: true },
});

/** A scripted provider failure (rate limit, outage, refused key...) for the next call. */
export const failingReply =
  (
    provider: ProviderId,
    kind: ProviderErrorKind,
    options: { retryable?: boolean; status?: number } = {},
  ): FakeCompletion =>
  () => {
    throw new ModelProviderError(provider, kind, { operation: 'complete', ...options });
  };

export type { FakeAdapterCall, FakeCompletion };
