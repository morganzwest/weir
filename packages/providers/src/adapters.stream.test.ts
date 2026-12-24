// Streamed completions replayed through every adapter (D-271). Each recorded completion fixture
// (fixtures/wire/<provider>.json) is turned into the provider's documented Server-Sent Events, its
// text split across several deltas and tool arguments across several fragments, and replayed: the
// streamed call must send the recorded request with the provider's stream switch, hand the text on
// in order, and resolve with the same normalised result (usage, cost, finish, tool calls) as the
// whole answer. Failures before the stream, part way through and a stream cut short are
// normalised as `complete`'s are, with fixed copy only.

import { PROVIDER_IDS, type ProviderId } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import type { CompletionResult } from './adapter';
import { createModelAdapter } from './adapters';
import { ModelProviderError } from './errors';
import { SEEDED_PRICES } from './fixtures/price-list';
import anthropic from './fixtures/wire/anthropic.json' with { type: 'json' };
import azure from './fixtures/wire/azure.json' with { type: 'json' };
import google from './fixtures/wire/google.json' with { type: 'json' };
import { type CompletionInput, completionInput, FIXTURE_KEY } from './fixtures/wire/inputs';
import mistral from './fixtures/wire/mistral.json' with { type: 'json' };
import openai from './fixtures/wire/openai.json' with { type: 'json' };
import { priceBookFrom } from './pricing';
import type { Transport } from './transport';

interface FixtureCase {
  name: string;
  call: 'complete' | 'embed';
  input?: string;
  model: string;
  request?: { method: string; url: string; headers: Record<string, string>; body: unknown };
  response: { status: number; headers: Record<string, string>; body: unknown };
  expect?: Record<string, unknown>;
  expectError?: { kind: string; retryable: boolean; status?: number; retryAfterMs?: number };
}

interface Fixture {
  adapterOptions?: { endpoint?: string };
  cases: FixtureCase[];
}

const FIXTURES = { anthropic, openai, google, mistral, azure } as unknown as Record<
  ProviderId,
  Fixture
>;
const prices = priceBookFrom(SEEDED_PRICES);
const NOW = new Date('2026-12-05T10:00:00Z');

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

/** Splits text in three pieces (some may be empty), so deltas cross words and characters. */
function pieces(text: string): string[] {
  const a = Math.floor(text.length / 3);
  const b = Math.floor((2 * text.length) / 3);
  return [text.slice(0, a), text.slice(a, b), text.slice(b)].filter((p) => p !== '');
}

interface SseEvent {
  event?: string;
  data: unknown;
}

function sseText(events: readonly SseEvent[]): string {
  return events
    .map(
      (e) =>
        `${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`,
    )
    .join('');
}

/** The Messages API stream of a whole answer (message_start … message_stop). */
function anthropicEvents(body: Json): SseEvent[] {
  const { content, usage, stop_reason, stop_sequence, ...message } = body;
  const u = record(usage);
  const events: SseEvent[] = [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          ...message,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { ...u, output_tokens: 1 },
        },
      },
    },
    { event: 'ping', data: { type: 'ping' } },
  ];
  for (const [index, raw] of (Array.isArray(content) ? content : []).entries()) {
    const block = record(raw);
    if (block.type === 'text') {
      events.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
      });
      for (const text of pieces(String(block.text))) {
        events.push({
          event: 'content_block_delta',
          data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text } },
        });
      }
    } else {
      events.push({
        event: 'content_block_start',
        data: {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        },
      });
      for (const partial_json of pieces(JSON.stringify(block.input))) {
        events.push({
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index,
            delta: { type: 'input_json_delta', partial_json },
          },
        });
      }
    }
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
  }
  events.push(
    {
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason, stop_sequence: stop_sequence ?? null },
        usage: { output_tokens: u.output_tokens },
      },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  );
  return events;
}

/** A Chat Completions stream of a whole answer; usage in a last chunk (OpenAI) or the finish. */
function chatEvents(body: Json, usageInFinish: boolean): SseEvent[] {
  const choice = record(Array.isArray(body.choices) ? body.choices[0] : undefined);
  const message = record(choice.message);
  const base = { id: 'chatcmpl-stream', object: 'chat.completion.chunk', model: body.model };
  const chunk = (delta: Json, finish: unknown = null, extra: Json = {}) => ({
    data: { ...base, choices: [{ index: 0, delta, finish_reason: finish }], ...extra },
  });
  const events: SseEvent[] = [chunk({ role: 'assistant', content: '' })];
  if (typeof message.content === 'string') {
    for (const content of pieces(message.content)) events.push(chunk({ content }));
  } else if (Array.isArray(message.content)) {
    // Mistral may send content as text chunks, in the stream too.
    for (const part of message.content.map(record)) {
      for (const text of pieces(String(part.text))) {
        events.push(chunk({ content: [{ type: 'text', text }] }));
      }
    }
  }
  for (const [index, raw] of (Array.isArray(message.tool_calls)
    ? message.tool_calls
    : []
  ).entries()) {
    const call = record(raw);
    const fn = record(call.function);
    events.push(
      chunk({
        tool_calls: [
          { index, id: call.id, type: 'function', function: { name: fn.name, arguments: '' } },
        ],
      }),
    );
    const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
    for (const part of pieces(args)) {
      events.push(chunk({ tool_calls: [{ index, function: { arguments: part } }] }));
    }
  }
  if (usageInFinish) {
    events.push(chunk({}, choice.finish_reason, { usage: body.usage }));
  } else {
    events.push(chunk({}, choice.finish_reason));
    events.push({ data: { ...base, choices: [], usage: body.usage } });
  }
  events.push({ data: '[DONE]' });
  return events;
}

/** `:streamGenerateContent?alt=sse` partial answers; the last carries the finish and usage. */
function googleEvents(body: Json): SseEvent[] {
  const { candidates, usageMetadata, ...rest } = body;
  const candidate = record(Array.isArray(candidates) ? candidates[0] : undefined);
  if (!Array.isArray(candidates)) return [{ data: { ...rest, usageMetadata } }];
  const parts = Array.isArray(record(candidate.content).parts)
    ? (record(candidate.content).parts as unknown[])
    : [];
  const events: SseEvent[] = [];
  const partEvent = (part: unknown) => ({
    data: { candidates: [{ content: { parts: [part], role: 'model' }, index: 0 }], ...rest },
  });
  for (const raw of parts) {
    const part = record(raw);
    if (typeof part.text === 'string') {
      for (const text of pieces(part.text)) events.push(partEvent({ ...part, text }));
    } else events.push(partEvent(part));
  }
  events.push({
    data: {
      candidates: [
        {
          content: { parts: [{ text: '' }], role: 'model' },
          finishReason: candidate.finishReason,
          index: 0,
        },
      ],
      usageMetadata,
      ...rest,
    },
  });
  return events;
}

function streamOf(provider: ProviderId, body: unknown): string {
  const json = record(body);
  if (provider === 'anthropic') return sseText(anthropicEvents(json));
  if (provider === 'google') return sseText(googleEvents(json));
  return sseText(chatEvents(json, provider === 'mistral'));
}

/** A body delivered `size` bytes at a time, optionally failing after it is sent. */
function bodyOf(text: string, size = 17, failAfter?: Error): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) {
        if (failAfter) controller.error(failAfter);
        else controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function replay(answer: () => Response) {
  const sent: Sent[] = [];
  const transport: Transport = async (url, init) => {
    sent.push({
      url,
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    return answer();
  };
  return { transport, sent };
}

const eventStream = (text: string, failAfter?: Error) => () =>
  new Response(bodyOf(text, 17, failAfter), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

function adapterFor(provider: ProviderId, transport: Transport) {
  const endpoint = FIXTURES[provider].adapterOptions?.endpoint;
  return createModelAdapter(provider, {
    apiKey: FIXTURE_KEY,
    prices,
    transport,
    now: () => NOW,
    ...(endpoint ? { endpoint } : {}),
  });
}

async function streamed(
  provider: ProviderId,
  input: CompletionInput,
  model: string,
  transport: Transport,
  signal?: AbortSignal,
) {
  const adapter = adapterFor(provider, transport);
  if (!adapter.stream) throw new Error(`${provider} does not stream`);
  const deltas: string[] = [];
  const result = adapter.stream(completionInput(input, model, signal), {
    onText: (delta) => deltas.push(delta),
  });
  return { result, deltas };
}

async function failureOf(promise: Promise<unknown>): Promise<ModelProviderError> {
  const error = await promise.then(
    () => {
      throw new Error('Expected the call to fail.');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ModelProviderError);
  return error as ModelProviderError;
}

const STREAM_FLAGS: Record<ProviderId, Json> = {
  anthropic: { stream: true },
  openai: { stream: true, stream_options: { include_usage: true } },
  azure: { stream: true, stream_options: { include_usage: true } },
  mistral: { stream: true },
  google: {},
};

const streamUrl = (provider: ProviderId, url: string) =>
  provider === 'google' ? url.replace(':generateContent', ':streamGenerateContent?alt=sse') : url;

const answered = PROVIDER_IDS.flatMap((provider) =>
  FIXTURES[provider].cases
    .filter((c) => c.call === 'complete' && c.response.status === 200)
    .map((c) => [provider, c.name, c] as const),
);

const refused = PROVIDER_IDS.flatMap((provider) =>
  FIXTURES[provider].cases
    .filter((c) => c.call === 'complete' && c.response.status !== 200 && c.expectError)
    .map((c) => [provider, c.name, c] as const),
);

describe('streamed completions (D-271)', () => {
  it('every provider streams', () => {
    for (const provider of PROVIDER_IDS) {
      expect(adapterFor(provider, replay(eventStream('')).transport).stream).toBeTypeOf('function');
    }
  });

  it.each(answered)('%s %s streams to the same answer', async (provider, _name, c) => {
    const { transport, sent } = replay(eventStream(streamOf(provider, c.response.body)));
    const { result, deltas } = await streamed(
      provider,
      c.input as CompletionInput,
      c.model,
      transport,
    );
    if (c.expectError) {
      const e = await failureOf(result);
      expect({ kind: e.kind, retryable: e.retryable }).toEqual({
        kind: c.expectError.kind,
        retryable: c.expectError.retryable,
      });
      return;
    }
    const { raw: _raw, ...normalised } = (await result) as CompletionResult;
    expect(normalised).toEqual({ ...c.expect, model: c.model });
    // Only answer text is handed on, in order, and never empty pieces.
    expect(deltas.join('')).toBe((c.expect?.text as string | undefined) ?? '');
    expect(deltas.every((d) => d !== '')).toBe(true);
    if (typeof c.expect?.text === 'string' && c.expect.text.length >= 3) {
      expect(deltas.length).toBeGreaterThan(1);
    }

    expect(sent).toHaveLength(1);
    const [request] = sent;
    const recorded = c.request;
    if (recorded) {
      expect(request?.url).toBe(streamUrl(provider, recorded.url));
      expect(request?.body).toEqual({ ...record(recorded.body), ...STREAM_FLAGS[provider] });
    }
    expect(request?.headers.accept).toBe('text/event-stream');
    expect(request?.url).not.toContain(FIXTURE_KEY);
  });

  it.each(refused)('%s %s is refused as complete refuses it', async (provider, _name, c) => {
    const { transport } = replay(
      () =>
        new Response(JSON.stringify(c.response.body), {
          status: c.response.status,
          headers: c.response.headers,
        }),
    );
    const { result, deltas } = await streamed(
      provider,
      (c.input ?? 'text') as CompletionInput,
      c.model,
      transport,
    );
    const e = await failureOf(result);
    expect({
      kind: e.kind,
      retryable: e.retryable,
      ...(c.expectError?.status === undefined ? {} : { status: e.status }),
      ...(c.expectError?.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }),
    }).toEqual(c.expectError);
    expect(deltas).toEqual([]);
    expect(JSON.stringify(c.response.body)).not.toContain(e.detail);
  });
});

/** The text fixture's stream cut before its last event, and an error event in its place. */
const MID_STREAM_ERRORS: Record<ProviderId, SseEvent> = {
  anthropic: {
    event: 'error',
    data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
  },
  openai: { data: { error: { message: 'The server had an error.', type: 'server_error' } } },
  azure: { data: { error: { message: 'The server had an error.', type: 'server_error' } } },
  mistral: { data: { object: 'error', message: 'Service unavailable', type: 'service_error' } },
  google: { data: { error: { code: 503, message: 'Overloaded.', status: 'UNAVAILABLE' } } },
};

function textCase(provider: ProviderId): FixtureCase {
  const found = FIXTURES[provider].cases.find((c) => c.name === 'text');
  if (!found) throw new Error(`${provider} has no text fixture`);
  return found;
}

/** The events of the text fixture up to (and including) its first text delta. */
function firstEvents(provider: ProviderId): SseEvent[] {
  const body = record(textCase(provider).response.body);
  const events =
    provider === 'anthropic'
      ? anthropicEvents(body)
      : provider === 'google'
        ? googleEvents(body)
        : chatEvents(body, provider === 'mistral');
  const first = events.findIndex((e) => {
    const text = JSON.stringify(e.data);
    return (
      text.includes('text_delta') || text.includes('"content":"Ch') || text.includes('"text":"Ch')
    );
  });
  return events.slice(0, first + 1);
}

describe('streams that fail part way (D-271)', () => {
  it.each(PROVIDER_IDS)('%s: an error event after some text is normalised', async (provider) => {
    const { transport } = replay(
      eventStream(sseText([...firstEvents(provider), MID_STREAM_ERRORS[provider]])),
    );
    const c = textCase(provider);
    const { result, deltas } = await streamed(provider, 'text', c.model, transport);
    const e = await failureOf(result);
    expect(e.kind).toBe('overloaded');
    expect(e.retryable).toBe(true);
    expect(e.provider).toBe(provider);
    expect(e.operation).toBe('complete');
    // The caller saw the text sent before the failure and must discard it.
    expect(deltas.join('').length).toBeGreaterThan(0);
    // Fixed copy only, never the provider's words.
    for (const words of ['Overloaded', 'The server had an error.', 'Service unavailable']) {
      expect(e.detail).not.toContain(words);
    }
  });

  it.each(PROVIDER_IDS)('%s: a stream that ends early is unreadable', async (provider) => {
    const { transport } = replay(eventStream(sseText(firstEvents(provider))));
    const { result, deltas } = await streamed(
      provider,
      'text',
      textCase(provider).model,
      transport,
    );
    const e = await failureOf(result);
    expect({ kind: e.kind, retryable: e.retryable }).toEqual({ kind: 'unknown', retryable: true });
    expect(deltas.length).toBeGreaterThan(0);
  });

  it.each(PROVIDER_IDS)('%s: a dropped connection is an outage', async (provider) => {
    const drop = new TypeError('terminated');
    const { transport } = replay(eventStream(sseText(firstEvents(provider)), drop));
    const { result } = await streamed(provider, 'text', textCase(provider).model, transport);
    const e = await failureOf(result);
    expect({ kind: e.kind, retryable: e.retryable }).toEqual({
      kind: 'overloaded',
      retryable: true,
    });
  });

  it('an unreadable event is unknown, and the caller abort is rethrown as is', async () => {
    const garbled = replay(eventStream('data: {not json\n\n'));
    const first = await streamed('openai', 'text', 'gpt-5-mini', garbled.transport);
    expect((await failureOf(first.result)).kind).toBe('unknown');

    const controller = new AbortController();
    const reason = new Error('the turn was cancelled');
    // As fetch does: aborting the request's signal errors the body being read.
    const stalled: Transport = async (_url, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(new TextEncoder().encode(sseText(firstEvents('openai'))));
            init.signal?.addEventListener('abort', () => stream.error(init.signal?.reason));
            setTimeout(() => controller.abort(reason), 5);
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    const aborted = await streamed('openai', 'text', 'gpt-5-mini', stalled, controller.signal);
    const deltas = aborted.deltas;
    await expect(aborted.result).rejects.toBe(reason);
    expect(deltas.length).toBeGreaterThan(0);
  });
});
