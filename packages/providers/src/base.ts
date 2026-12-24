// What every adapter shares (D-118): request checks, the HTTP call with timeout and error
// normalisation, the OTel span with token attributes, and the cost. Provider modules only map the
// request to their wire format and the answer back.
//
// Spans never carry prompt text, completions, tool arguments, the system prompt or the key: only
// the provider, model, limits, token counts, finish reason, tool counts, cost, status and error
// kind.
//
// D-271: a streamed completion goes through the same path (span `provider.complete` with
// `weir.provider.stream`, the same request checks, timeout, error normalisation, cost and metrics);
// the provider module reads the Server-Sent Events, hands text deltas on and assembles the answer
// it would have received whole, so both calls share one parser.

import { type Span, SpanKind } from '@opentelemetry/api';
import type { ProviderId } from '@weir/schemas';
import { getMeter, span } from '@weir/telemetry';
import type {
  CompletionRequest,
  CompletionResult,
  EmbeddingRequest,
  EmbeddingResult,
  KeyTestOptions,
  ModelAdapter,
} from './adapter';
import {
  kindForStatus,
  ModelProviderError,
  type ProviderErrorKind,
  type ProviderOperation,
  parseRetryAfter,
} from './errors';
import { testProviderKey } from './key-test';
import { costMicroPence, emptyPriceBook, type PriceBook } from './pricing';
import { readSse, type SseMessage, SseTooLargeError } from './sse';
import { fetchTransport, type Transport } from './transport';

export const DEFAULT_COMPLETION_TIMEOUT_MS = 60_000;

// Metrics (T8.1, CONVENTIONS §12, D-176). Labels stay bounded: provider, model, operation, outcome
// (`ok` or the error kind) and token direction. Never tenant IDs or content.
const METER = '@weir/providers';

function recordCall(
  provider: ProviderId,
  model: string,
  operation: 'complete' | 'embed',
  started: number,
  outcome: ProviderErrorKind | 'ok',
): void {
  getMeter(METER)
    .createHistogram('weir_provider_duration_ms', {
      description: 'Model provider call duration in milliseconds, by outcome',
    })
    .record(performance.now() - started, { provider, model, operation, outcome });
}

function recordUsage(
  provider: ProviderId,
  model: string,
  tokens: { in: number; out?: number },
  costMicroPence: number | null,
): void {
  const meter = getMeter(METER);
  const counted = meter.createCounter('weir_agent_tokens_total', {
    description: 'Model tokens used, by provider, model and direction',
  });
  counted.add(tokens.in, { provider, model, direction: 'in' });
  if (tokens.out !== undefined) counted.add(tokens.out, { provider, model, direction: 'out' });
  if (costMicroPence !== null) {
    meter
      .createCounter('weir_agent_cost_pence_total', {
        description: 'Model cost in pence at list price, by provider and model',
      })
      .add(costMicroPence / 1_000_000, { provider, model });
  }
}

/** How an adapter is built (D-118). `apiKey` is a secret: never log it or put it in a span. */
export interface AdapterOptions {
  apiKey: string;
  /** Azure OpenAI resource endpoint. */
  endpoint?: string;
  /** Prices for `price()` and `costMicroPence`; without one, every cost is null. */
  prices?: PriceBook;
  transport?: Transport;
  timeoutMs?: number;
  /** For price lookups and Retry-After dates. */
  now?: () => Date;
}

/** `gen_ai.system` per OpenTelemetry semantic conventions. */
const GEN_AI_SYSTEM: Readonly<Record<ProviderId, string>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'gcp.gemini',
  mistral: 'mistral_ai',
  azure: 'az.ai.openai',
};

/** A model name safe to put in a URL path or header (Azure deployments, Google models). */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/** A provider's refinement of the status-based kind, from the error body. */
export type ErrorRefiner = (
  status: number,
  body: unknown,
) => { kind?: ProviderErrorKind; retryable?: boolean } | undefined;

export interface HttpCall {
  /** POSTs JSON and returns the parsed JSON answer, or throws ModelProviderError. */
  post(url: string, headers: Record<string, string>, body: unknown): Promise<unknown>;
  /**
   * POSTs JSON asking for Server-Sent Events and yields them as they arrive (D-271). A refused
   * request, a dropped connection, our timeout and an unreadable stream throw ModelProviderError
   * as `post` does; the caller's abort is rethrown as is.
   */
  events(url: string, headers: Record<string, string>, body: unknown): AsyncGenerator<SseMessage>;
}

/** Text deltas of a streamed answer, handed on as they are read (D-271). */
export type TextSink = (delta: string) => void;

export interface ProviderImpl {
  complete(request: CompletionRequest, http: HttpCall): Promise<Omit<CompletionResult, 'model'>>;
  /** D-271: the same answer over the provider's streaming API, with text deltas on `onText`. */
  stream?(
    request: CompletionRequest,
    http: HttpCall,
    onText: TextSink,
  ): Promise<Omit<CompletionResult, 'model'>>;
  embed?(
    request: EmbeddingRequest,
    http: HttpCall,
  ): Promise<Pick<EmbeddingResult, 'vectors' | 'usage'>>;
  refineError?: ErrorRefiner;
}

const MAX_ERROR_BODY = 64 * 1024;

async function readErrorBody(response: Response): Promise<unknown> {
  try {
    const text = (await response.text()).slice(0, MAX_ERROR_BODY);
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function httpCall(
  provider: ProviderId,
  operation: ProviderOperation,
  transport: Transport,
  signal: AbortSignal,
  callerSignal: AbortSignal,
  active: Span,
  refine: ErrorRefiner | undefined,
  now: () => Date,
): HttpCall {
  /** A failure to send or read: the caller's abort as is, else our timeout or an outage. */
  const transportError = (error: unknown): unknown => {
    if (callerSignal.aborted) return callerSignal.reason;
    const timedOut =
      signal.aborted ||
      (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
    return new ModelProviderError(provider, timedOut ? 'timeout' : 'overloaded', {
      operation,
      cause: error instanceof Error ? { name: error.name } : undefined,
    });
  };

  const send = async (
    url: string,
    headers: Record<string, string>,
    body: unknown,
    accept: string,
  ): Promise<Response> => {
    let response: Response;
    try {
      response = await transport(url, {
        method: 'POST',
        headers: {
          accept,
          'content-type': 'application/json',
          'user-agent': 'Weir',
          ...headers,
        },
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      });
    } catch (error) {
      throw transportError(error);
    }
    active.setAttribute('http.response.status_code', response.status);
    if (!response.ok) {
      const errorBody = await readErrorBody(response);
      const refined = refine?.(response.status, errorBody);
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), now());
      throw new ModelProviderError(provider, refined?.kind ?? kindForStatus(response.status), {
        operation,
        status: response.status,
        ...(refined?.retryable === undefined ? {} : { retryable: refined.retryable }),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    return response;
  };

  return {
    async post(url, headers, body) {
      const response = await send(url, headers, body, 'application/json');
      try {
        return (await response.json()) as unknown;
      } catch {
        if (callerSignal.aborted) throw callerSignal.reason;
        throw new ModelProviderError(provider, signal.aborted ? 'timeout' : 'unknown', {
          operation,
          status: response.status,
        });
      }
    },
    async *events(url, headers, body) {
      const response = await send(url, headers, body, 'text/event-stream');
      if (!response.body) throw unexpectedAnswer(provider, operation);
      try {
        yield* readSse(response.body);
      } catch (error) {
        if (error instanceof SseTooLargeError) {
          throw new ModelProviderError(provider, 'unknown', { operation, status: response.status });
        }
        throw transportError(error);
      }
    },
  };
}

/**
 * A provider's error event part way through a stream (D-271): its body refined as an HTTP error
 * body would be, else an outage (retryable). Fixed copy only, as every provider error.
 */
export function midStreamError(
  provider: ProviderId,
  refine: ErrorRefiner | undefined,
  body: unknown,
): ModelProviderError {
  const refined = refine?.(200, body);
  return new ModelProviderError(provider, refined?.kind ?? 'overloaded', {
    operation: 'complete',
    ...(refined?.retryable === undefined ? {} : { retryable: refined.retryable }),
  });
}

/** The JSON of a stream event, or an unreadable answer. */
export function eventJson(provider: ProviderId, data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    throw unexpectedAnswer(provider, 'complete');
  }
}

function checkCompletion(provider: ProviderId, request: CompletionRequest): void {
  const valid =
    MODEL_NAME.test(request.model) &&
    Number.isInteger(request.maxTokens) &&
    request.maxTokens > 0 &&
    request.maxTokens <= 1_000_000 &&
    Number.isFinite(request.temperature) &&
    request.temperature >= 0 &&
    request.temperature <= 2 &&
    request.messages.length > 0;
  if (!valid) throw new ModelProviderError(provider, 'invalid_request', { operation: 'complete' });
}

function checkEmbedding(provider: ProviderId, request: EmbeddingRequest): void {
  const valid =
    MODEL_NAME.test(request.model) &&
    request.input.length > 0 &&
    request.input.length <= 2048 &&
    (request.dimensions === undefined ||
      (Number.isInteger(request.dimensions) &&
        request.dimensions > 0 &&
        request.dimensions <= 8192));
  if (!valid) throw new ModelProviderError(provider, 'invalid_request', { operation: 'embed' });
}

/** A malformed success answer (D-118: `unknown`, retryable). */
export const unexpectedAnswer = (provider: ProviderId, operation: ProviderOperation) =>
  new ModelProviderError(provider, 'unknown', { operation });

/** Builds a ModelAdapter from a provider's wire mapping. */
export function defineAdapter(
  provider: ProviderId,
  options: AdapterOptions,
  impl: ProviderImpl,
): ModelAdapter {
  const transport = options.transport ?? fetchTransport;
  const prices = options.prices ?? emptyPriceBook();
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS;

  const run = async <T>(
    operation: 'complete' | 'embed',
    callerSignal: AbortSignal,
    attrs: Record<string, string | number | undefined>,
    fn: (http: HttpCall, active: Span) => Promise<T>,
  ): Promise<T> => {
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);
    const started = performance.now();
    const model = String(attrs['gen_ai.request.model']);
    return span(
      `provider.${operation}`,
      {
        'weir.provider': provider,
        // No `gen_ai.operation.name`: the span redactor censors any `*.name` attribute (it can be
        // a person's name), so the span name says the operation instead.
        'gen_ai.system': GEN_AI_SYSTEM[provider],
        ...attrs,
      },
      async (active) => {
        try {
          const result = await fn(
            httpCall(
              provider,
              operation,
              transport,
              signal,
              callerSignal,
              active,
              impl.refineError,
              now,
            ),
            active,
          );
          recordCall(provider, model, operation, started, 'ok');
          return result;
        } catch (error) {
          const kind = error instanceof ModelProviderError ? error.kind : 'unknown';
          if (error instanceof ModelProviderError) active.setAttribute('error.type', error.kind);
          recordCall(provider, model, operation, started, kind);
          throw error;
        }
      },
      { kind: SpanKind.CLIENT },
    );
  };

  const completionAttrs = (request: CompletionRequest) => ({
    'gen_ai.request.model': request.model,
    'gen_ai.request.max_tokens': request.maxTokens,
    'gen_ai.request.temperature': request.temperature,
    'weir.provider.tools': request.tools?.length ?? 0,
    'weir.provider.json_output': request.responseSchema ? 1 : 0,
  });

  /** Usage on the span and the meters, and the cost at the price in force. */
  const settle = (
    request: CompletionRequest,
    answer: Omit<CompletionResult, 'model'>,
    active: Span,
  ): CompletionResult => {
    const price = prices.find(provider, request.model, now());
    const cost = price ? costMicroPence(answer.usage, price) : null;
    active.setAttributes({
      'gen_ai.usage.input_tokens': answer.usage.in,
      'gen_ai.usage.output_tokens': answer.usage.out,
      'gen_ai.response.finish_reasons': [answer.finish ?? 'other'],
      'weir.provider.tool_calls': answer.toolCalls?.length ?? 0,
    });
    if (cost !== null) active.setAttribute('weir.cost_micro_pence', cost);
    recordUsage(provider, request.model, answer.usage, cost);
    return { ...answer, model: request.model, costMicroPence: cost };
  };

  const adapter: ModelAdapter = {
    provider,
    async complete(request) {
      checkCompletion(provider, request);
      return run('complete', request.signal, completionAttrs(request), async (http, active) =>
        settle(request, await impl.complete(request, http), active),
      );
    },
    testKey(apiKey: string, test: KeyTestOptions = {}) {
      const endpoint = test.endpoint ?? options.endpoint;
      return testProviderKey(provider, apiKey, {
        fetch: transport as typeof fetch,
        ...(endpoint ? { endpoint } : {}),
        ...(test.signal ? { signal: test.signal } : {}),
      });
    },
    price: (model) => prices.price(provider, model, now()),
  };

  const stream = impl.stream;
  if (stream) {
    // D-271: the time to the first text is on the span (a number, never the text).
    adapter.stream = async (request, handlers) => {
      checkCompletion(provider, request);
      return run(
        'complete',
        request.signal,
        { ...completionAttrs(request), 'weir.provider.stream': 1 },
        async (http, active) => {
          const started = performance.now();
          let first = true;
          const answer = await stream(request, http, (delta) => {
            if (delta === '') return;
            if (first) {
              first = false;
              active.setAttribute(
                'weir.provider.first_text_ms',
                Math.round(performance.now() - started),
              );
            }
            handlers.onText(delta);
          });
          return settle(request, answer, active);
        },
      );
    };
  }

  const embed = impl.embed;
  if (embed) {
    adapter.embed = async (request) => {
      checkEmbedding(provider, request);
      return run(
        'embed',
        request.signal,
        {
          'gen_ai.request.model': request.model,
          'weir.provider.inputs': request.input.length,
          ...(request.dimensions ? { 'weir.provider.dimensions': request.dimensions } : {}),
        },
        async (http, active) => {
          const answer = await embed(request, http);
          if (
            answer.vectors.length !== request.input.length ||
            answer.vectors.some(
              (v) =>
                v.length === 0 ||
                v.length !== answer.vectors[0]?.length ||
                (request.dimensions !== undefined && v.length !== request.dimensions) ||
                v.some((x) => typeof x !== 'number' || !Number.isFinite(x)),
            )
          ) {
            throw unexpectedAnswer(provider, 'embed');
          }
          const price = prices.find(provider, request.model, now());
          const cost = price ? costMicroPence({ in: answer.usage.in }, price) : null;
          active.setAttribute('gen_ai.usage.input_tokens', answer.usage.in);
          if (cost !== null) active.setAttribute('weir.cost_micro_pence', cost);
          recordUsage(provider, request.model, { in: answer.usage.in }, cost);
          return { ...answer, model: request.model, costMicroPence: cost };
        },
      );
    };
  }
  return adapter;
}

/** Parses JSON text from a model, or undefined (the caller's validation then fails the attempt). */
export function parseJsonText(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

/** A model name checked for use inside a URL path (Google models, Azure deployments). */
export function modelPath(provider: ProviderId, model: string, operation: ProviderOperation) {
  if (!MODEL_NAME.test(model)) {
    throw new ModelProviderError(provider, 'invalid_request', { operation });
  }
  return encodeURIComponent(model);
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
