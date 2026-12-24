// Deterministic fake model adapters (D-117, D-118). Integration tests use them through
// @weir/testing (which adds scripting helpers); the console and engine use them when
// WEIR_MODEL_PROVIDERS=fake so end-to-end tests never call a real provider. Refused in
// production.
//
// testKey: a key containing `invalid` is refused (`auth`), one containing `unavailable` fails as
// `overloaded`, anything else is accepted. complete: answers from a script (an entry may also
// throw, e.g. a ModelProviderError), else the smallest answer that follows a response schema
// (agent steps, D-125), else echoes the last message. embed (every provider but
// Anthropic, as the real ones): a deterministic hashed bag-of-words unit vector per input text
// (D-122), so texts sharing words are close. stream (D-271): the same answer as complete, its text
// handed on in pieces of `streamChunkChars` (optionally `streamDelayMs` apart); a scripted
// `FakeStreamFailure` sends its deltas and then fails, as a provider that drops part way through.

import { PROVIDER_IDS, type ProviderId } from '@weir/schemas';
import type {
  CompletionRequest,
  CompletionResult,
  EmbeddingRequest,
  KeyTestOptions,
  ModelAdapter,
  ProviderKeyTesters,
  StreamHandlers,
} from './adapter';
import { ModelProviderError } from './errors';
import { httpKeyTesters } from './key-test';
import { costMicroPence, emptyPriceBook, type PriceBook } from './pricing';

/**
 * D-271: a scripted stream that sends `deltas` and then fails with `error` (a provider dropping
 * part way through). `complete` given one throws `error` at once.
 */
export interface FakeStreamFailure {
  deltas: string[];
  error: unknown;
}

/** A scripted answer, a stream failure, or a function of the request (which may throw). */
export type FakeCompletion =
  | CompletionResult
  | FakeStreamFailure
  | ((request: CompletionRequest) => CompletionResult | Promise<CompletionResult>);

const isStreamFailure = (value: FakeCompletion): value is FakeStreamFailure =>
  typeof value === 'object' && 'deltas' in value && 'error' in value;

export interface FakeAdapterOptions {
  /** Answers for `complete`, used in order; when empty, `complete` echoes the last message. */
  script?: FakeCompletion[];
  /** Every testKey, complete and embed call, without keys or text (tests inspect it). */
  calls?: FakeAdapterCall[];
  /** Prices for `price()` and `costMicroPence` (default: none, costs are null). */
  prices?: PriceBook;
  /** Default vector size for `embed` without `dimensions`. Default 1536. */
  embeddingDimensions?: number;
  /** Characters per streamed delta (D-271). Default 12. */
  streamChunkChars?: number;
  /** Wait between streamed deltas, for offline demos (D-271). Default 0. */
  streamDelayMs?: number;
}

export type FakeAdapterCall =
  | { kind: 'testKey'; provider: ProviderId; endpoint: string | undefined; keyLength: number }
  | {
      kind: 'complete';
      provider: ProviderId;
      model: string;
      messages: number;
      tools: string[];
      json: boolean;
      /** Present on a streamed call (D-271). */
      stream?: true;
    }
  | { kind: 'embed'; provider: ProviderId; model: string; inputs: number };

const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
};

/** FNV-1a seeded xorshift: a deterministic unit vector with no meaning (text without words). */
function noiseEmbedding(text: string, dimensions: number): number[] {
  const vector: number[] = [];
  let state = fnv1a(text) || 1;
  for (let i = 0; i < dimensions; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    vector.push(state / 0xffffffff - 0.5);
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((x) => x / norm);
}

/** Words that carry no meaning for the fake embedder (D-122). */
const FAKE_STOPWORDS = new Set(
  'a an and are as at be by can do for from has have how i if in is it its me my no not of on or our so that the their there this to us was we what when where which who will with you your'.split(
    ' ',
  ),
);

/** Lower-cased words with a light suffix strip, so "refunds" meets "refund" (D-122). */
export function fakeEmbeddingTerms(text: string): string[] {
  const terms: string[] = [];
  for (const match of text
    .toLowerCase()
    .normalize('NFKC')
    .matchAll(/[\p{L}\p{N}]+/gu)) {
    let word = match[0];
    if (FAKE_STOPWORDS.has(word)) continue;
    if (word.length > 4 && word.endsWith('ing')) word = word.slice(0, -3);
    else if (word.length > 3 && word.endsWith('ed')) word = word.slice(0, -2);
    else if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss'))
      word = word.slice(0, -1);
    terms.push(word);
  }
  return terms;
}

/**
 * The fake embedding (D-122): a hashed bag of words. Each word adds to one of `dimensions` buckets
 * with a hashed sign, weighted by the square root of its count, and the vector is normalised. Texts
 * sharing words therefore have a higher cosine similarity, so offline retrieval tests and the
 * fake-provider console rank by meaning-ish overlap rather than by noise. Text without words gets
 * a deterministic noise vector, so every vector is a unit vector.
 */
export function fakeEmbedding(text: string, dimensions: number): number[] {
  const counts = new Map<string, number>();
  for (const term of fakeEmbeddingTerms(text)) counts.set(term, (counts.get(term) ?? 0) + 1);
  if (counts.size === 0) return noiseEmbedding(text, dimensions);
  const vector = new Array<number>(dimensions).fill(0);
  for (const [term, count] of counts) {
    const hash = fnv1a(term);
    const bucket = hash % dimensions;
    const sign = (fnv1a(`${term}#sign`) & 1) === 0 ? 1 : -1;
    vector[bucket] = (vector[bucket] ?? 0) + sign * Math.sqrt(count);
  }
  const norm = Math.hypot(...vector);
  return norm === 0 ? noiseEmbedding(text, dimensions) : vector.map((x) => x / norm);
}

/** Text the fake model writes into string fields of a structured answer. */
export const FAKE_STRUCTURED_TEXT = 'Answered by the test model.';

/**
 * The smallest value that follows `schema` (D-125): the first `enum` or `const` value, required
 * object properties only, empty arrays, zero (or the minimum) for numbers and a fixed sentence for
 * strings. Deterministic.
 */
export function fakeStructuredAnswer(schema: unknown, depth = 0): unknown {
  if (depth > 8 || schema === null || typeof schema !== 'object') return null;
  const s = schema as Record<string, unknown>;
  if ('const' in s) return s.const;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  switch (type) {
    case 'object': {
      const properties = (s.properties ?? {}) as Record<string, unknown>;
      const required = Array.isArray(s.required) ? (s.required as unknown[]) : [];
      const out: Record<string, unknown> = {};
      for (const name of required) {
        if (typeof name === 'string') out[name] = fakeStructuredAnswer(properties[name], depth + 1);
      }
      return out;
    }
    case 'array':
      return [];
    case 'integer':
    case 'number':
      return typeof s.minimum === 'number' ? s.minimum : 0;
    case 'boolean':
      return false;
    case 'null':
      return null;
    default:
      return FAKE_STRUCTURED_TEXT;
  }
}

/** A fake adapter for one provider. */
export function fakeModelAdapter(
  provider: ProviderId,
  options: FakeAdapterOptions = {},
): ModelAdapter {
  const script = options.script ?? [];
  const prices = options.prices ?? emptyPriceBook();
  const chunk = Math.max(1, options.streamChunkChars ?? 12);
  const delay = Math.max(0, options.streamDelayMs ?? 0);

  /** The next scripted (or default) answer, priced; a scripted stream failure as is. */
  const answerFor = async (
    request: CompletionRequest,
    stream: boolean,
  ): Promise<CompletionResult | { failure: FakeStreamFailure }> => {
    options.calls?.push({
      kind: 'complete',
      provider,
      model: request.model,
      messages: request.messages.length,
      tools: (request.tools ?? []).map((t) => t.name),
      json: request.responseSchema !== undefined,
      ...(stream ? { stream: true as const } : {}),
    });
    const next = script.shift();
    let answer: CompletionResult;
    if (next && isStreamFailure(next)) return { failure: next };
    if (next) {
      answer = typeof next === 'function' ? await next(request) : next;
    } else if (request.responseSchema) {
      // An agent step (D-125): a minimal answer that follows the schema, so the fake-provider
      // console and the demo kit can run flows with agent steps without a script.
      const json = fakeStructuredAnswer(request.responseSchema);
      const text = JSON.stringify(json);
      const prompt =
        request.system.length + request.messages.reduce((n, m) => n + m.content.length, 0);
      answer = { text, json, usage: { in: prompt, out: text.length }, raw: { fake: true } };
    } else {
      const last = request.messages.at(-1)?.content ?? '';
      answer = { text: last, usage: { in: last.length, out: last.length }, raw: { fake: true } };
    }
    const price = prices.find(provider, request.model);
    return {
      finish: answer.toolCalls?.length ? 'tool_calls' : 'stop',
      ...answer,
      model: request.model,
      costMicroPence: price ? costMicroPence(answer.usage, price) : null,
    };
  };

  const adapter: ModelAdapter = {
    provider,
    async testKey(apiKey: string, test: KeyTestOptions = {}) {
      options.calls?.push({
        kind: 'testKey',
        provider,
        endpoint: test.endpoint,
        keyLength: apiKey.length,
      });
      if (apiKey.includes('invalid'))
        throw new ModelProviderError(provider, 'auth', { status: 401 });
      if (apiKey.includes('unavailable')) {
        throw new ModelProviderError(provider, 'overloaded', { status: 503 });
      }
    },
    complete: async (request) => {
      const answer = await answerFor(request, false);
      if ('failure' in answer) throw answer.failure.error;
      return answer;
    },
    async stream(request: CompletionRequest, handlers: StreamHandlers) {
      const answer = await answerFor(request, true);
      const send = async (text: string) => {
        for (let at = 0; at < text.length; at += chunk) {
          if (at > 0 && delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          request.signal.throwIfAborted();
          handlers.onText(text.slice(at, at + chunk));
        }
      };
      if ('failure' in answer) {
        for (const delta of answer.failure.deltas) handlers.onText(delta);
        throw answer.failure.error;
      }
      await send(answer.text ?? '');
      return answer;
    },
    price: (model) => prices.price(provider, model),
  };
  if (provider !== 'anthropic') {
    adapter.embed = async (request: EmbeddingRequest) => {
      options.calls?.push({
        kind: 'embed',
        provider,
        model: request.model,
        inputs: request.input.length,
      });
      const dimensions = request.dimensions ?? options.embeddingDimensions ?? 1536;
      const tokens = request.input.reduce((sum, text) => sum + Math.ceil(text.length / 4), 0);
      const price = prices.find(provider, request.model);
      return {
        vectors: request.input.map((text) => fakeEmbedding(text, dimensions)),
        usage: { in: tokens, estimated: false },
        model: request.model,
        costMicroPence: price ? costMicroPence({ in: tokens }, price) : null,
      };
    };
  }
  return adapter;
}

/** One fake adapter per provider. */
export function fakeModelAdapters(
  options: FakeAdapterOptions = {},
): Readonly<Record<ProviderId, ModelAdapter>> {
  return Object.fromEntries(
    PROVIDER_IDS.map((provider) => [provider, fakeModelAdapter(provider, options)]),
  ) as Record<ProviderId, ModelAdapter>;
}

type Env = Readonly<Record<string, string | undefined>>;

/**
 * `live` or `fake` from WEIR_MODEL_PROVIDERS. `fake` is refused when NODE_ENV=production unless
 * WEIR_ALLOW_FAKE_MODELS=true (D-126): the containerised stack runs production builds, and the
 * offline demo overlay (infra/demo/phase-3) opts in explicitly, as WEIR_KEK_ALLOW_LOCAL_FILE does.
 */
export function modelProviderMode(env: Env): 'live' | 'fake' {
  const mode = env.WEIR_MODEL_PROVIDERS?.trim() || 'live';
  if (mode === 'fake') {
    if (env.NODE_ENV === 'production' && env.WEIR_ALLOW_FAKE_MODELS !== 'true') {
      throw new Error(
        'WEIR_MODEL_PROVIDERS=fake is not allowed in production. Set WEIR_ALLOW_FAKE_MODELS=true only for an offline demo.',
      );
    }
    return 'fake';
  }
  if (mode !== 'live') throw new Error('WEIR_MODEL_PROVIDERS must be live or fake.');
  return 'live';
}

/**
 * The key testers this process uses: the real HTTP test calls, or the fakes when
 * WEIR_MODEL_PROVIDERS=fake (refused when NODE_ENV=production).
 */
export function keyTestersFromEnv(env: Env): ProviderKeyTesters {
  return modelProviderMode(env) === 'fake' ? fakeModelAdapters() : httpKeyTesters();
}
