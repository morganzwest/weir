// Recorded wire fixtures replayed through every adapter (T3.4 Accept, D-118). Each fixture in
// fixtures/wire/<provider>.json holds, per case, the request the provider documents for the shared
// inputs (fixtures/wire/inputs.ts) and an answer hand-built in the provider's documented response
// format. The replay transport checks the adapter sends exactly that request (method, URL, key
// header, body) and answers with the recorded response; the test checks the normalised result,
// the cost in micro-pence, and the normalised error for every recorded failure.

import { PROVIDER_IDS, type ProviderId } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import type { CompletionResult, EmbeddingResult } from './adapter';
import { createModelAdapter } from './adapters';
import { ModelProviderError } from './errors';
import { SEEDED_PRICES } from './fixtures/price-list';
import anthropic from './fixtures/wire/anthropic.json' with { type: 'json' };
import azure from './fixtures/wire/azure.json' with { type: 'json' };
import google from './fixtures/wire/google.json' with { type: 'json' };
import {
  type CompletionInput,
  completionInput,
  EARLY_CHECKIN,
  embeddingInput,
  FIXTURE_KEY,
  REFUND_DECISION,
} from './fixtures/wire/inputs';
import mistral from './fixtures/wire/mistral.json' with { type: 'json' };
import openai from './fixtures/wire/openai.json' with { type: 'json' };
import { priceBookFrom } from './pricing';
import type { Transport } from './transport';

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

interface RecordedResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

interface FixtureCase {
  name: string;
  call: 'complete' | 'embed';
  input?: string;
  model: string;
  dimensions?: number;
  request?: RecordedRequest;
  response: RecordedResponse;
  expect?: Record<string, unknown>;
  expectError?: { kind: string; retryable: boolean; status?: number; retryAfterMs?: number };
}

interface Fixture {
  provider: string;
  adapterOptions?: { endpoint?: string };
  cases: FixtureCase[];
}

// JSON imports widen literals; the replay test reads them through these interfaces.
const FIXTURES = { anthropic, openai, google, mistral, azure } as unknown as Record<
  ProviderId,
  Fixture
>;
const prices = priceBookFrom(SEEDED_PRICES);
const NOW = new Date('2026-12-05T10:00:00Z');

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: RequestInit['redirect'];
  signal: AbortSignal | null | undefined;
}

function replay(response: RecordedResponse) {
  const sent: Sent[] = [];
  const transport: Transport = async (url, init) => {
    sent.push({
      url,
      method: String(init.method),
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      redirect: init.redirect,
      signal: init.signal,
    });
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: response.headers,
    });
  };
  return { transport, sent };
}

function adapterFor(provider: ProviderId, transport: Transport, endpoint?: string) {
  const fixture = FIXTURES[provider];
  const configured = endpoint ?? fixture.adapterOptions?.endpoint;
  return createModelAdapter(provider, {
    apiKey: FIXTURE_KEY,
    prices,
    transport,
    now: () => NOW,
    ...(configured ? { endpoint: configured } : {}),
  });
}

async function run(provider: ProviderId, c: FixtureCase, transport: Transport) {
  const adapter = adapterFor(provider, transport);
  if (c.call === 'complete') {
    return adapter.complete(completionInput(c.input as CompletionInput, c.model));
  }
  if (!adapter.embed) throw new Error(`${provider} has no embeddings`);
  return adapter.embed(embeddingInput(c.model, c.dimensions));
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected the call to fail.');
    },
    (error: unknown) => error,
  );
}

const cases = PROVIDER_IDS.flatMap((provider) =>
  FIXTURES[provider].cases.map((c) => [provider, c.name, c] as const),
);

describe('recorded fixtures replay (D-118)', () => {
  it('cover text, a tool call and JSON output for every provider, and embeddings where offered', () => {
    for (const provider of PROVIDER_IDS) {
      const names = FIXTURES[provider].cases.filter((c) => c.expect).map((c) => c.name);
      expect(names).toEqual(expect.arrayContaining(['text', 'toolCall', 'json']));
      expect(names.includes('embed')).toBe(provider !== 'anthropic');
      const kinds = FIXTURES[provider].cases.map((c) => c.expectError?.kind).filter(Boolean);
      expect(kinds).toEqual(expect.arrayContaining(['rate_limit', 'auth']));
    }
  });

  it.each(cases)('%s %s', async (provider, _name, c) => {
    const { transport, sent } = replay(c.response);
    if (c.expectError) {
      const error = await failureOf(run(provider, c, transport));
      expect(error).toBeInstanceOf(ModelProviderError);
      const e = error as ModelProviderError;
      expect({
        kind: e.kind,
        retryable: e.retryable,
        ...(c.expectError.status === undefined ? {} : { status: e.status }),
        ...(c.expectError.retryAfterMs === undefined ? {} : { retryAfterMs: e.retryAfterMs }),
      }).toEqual(c.expectError);
      expect(e.provider).toBe(provider);
      expect(e.operation).toBe(c.call);
      // Fixed copy only: no provider text, no key.
      const responseText = JSON.stringify(c.response.body);
      expect(responseText).not.toContain(e.detail);
      expect(JSON.stringify({ ...e, message: e.message })).not.toContain(FIXTURE_KEY);
      return;
    }

    const result = (await run(provider, c, transport)) as CompletionResult | EmbeddingResult;
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request?.url).not.toContain(FIXTURE_KEY);
    expect(request?.redirect).toBe('error');
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    const recorded = c.request;
    if (recorded) {
      expect(request?.method).toBe(recorded.method);
      expect(request?.url).toBe(recorded.url);
      for (const [name, value] of Object.entries(recorded.headers)) {
        expect(request?.headers[name], name).toBe(value.replace('$KEY', FIXTURE_KEY));
      }
      expect(request?.body).toEqual(recorded.body);
    }

    const { raw: _raw, ...normalised } = result as CompletionResult;
    expect(normalised).toEqual({ ...c.expect, model: c.model });
    if (c.call === 'complete') expect((result as CompletionResult).raw).toEqual(c.response.body);
  });
});

const okFor = Object.fromEntries(
  PROVIDER_IDS.map((p) => [p, FIXTURES[p].cases.find((c) => c.name === 'text')?.response]),
) as Record<ProviderId, RecordedResponse>;

describe('request mapping beyond the fixtures', () => {
  it('Anthropic offers the output tool alongside contract tools with tool_choice auto (D-208)', async () => {
    const { transport, sent } = replay(okFor.anthropic);
    await adapterFor('anthropic', transport).complete({
      ...completionInput('toolCall', 'claude-sonnet-5-5'),
      responseSchema: { type: 'string', enum: ['yes', 'no'] },
    });
    const body = sent[0]?.body as { tools: { name: string; input_schema: unknown }[] } & {
      tool_choice: unknown;
    };
    expect(body.tools.map((t) => t.name)).toEqual(['booking_early_checkin_request', 'weir_output']);
    // A non-object schema is wrapped, as Anthropic tool inputs must be objects.
    expect(body.tools[1]?.input_schema).toEqual({
      type: 'object',
      properties: { value: { type: 'string', enum: ['yes', 'no'] } },
      required: ['value'],
    });
    expect(body.tool_choice).toEqual({ type: 'auto' });
  });

  it('Anthropic unwraps a wrapped structured answer', async () => {
    const { transport } = replay({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        content: [{ type: 'tool_use', id: 't', name: 'weir_output', input: { value: 'yes' } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    const result = await adapterFor('anthropic', transport).complete({
      ...completionInput('text', 'claude-haiku-5-5'),
      responseSchema: { type: 'string' },
    });
    expect([result.json, result.finish]).toEqual(['yes', 'stop']);
  });

  it('Google forces an output function when tools and a response schema meet', async () => {
    const { transport, sent } = replay({
      status: 200,
      headers: {},
      body: {
        candidates: [
          {
            content: { parts: [{ functionCall: { name: 'weir_output', args: { ok: 1 } } }] },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
      },
    });
    const result = await adapterFor('google', transport).complete({
      ...completionInput('toolCall', 'gemini-2.5-pro'),
      responseSchema: REFUND_DECISION,
    });
    const body = sent[0]?.body as Record<string, unknown>;
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
    expect(body.generationConfig).toEqual({ temperature: 0.2, maxOutputTokens: 512 });
    expect(JSON.stringify(body.tools)).toContain('weir_output');
    expect([result.json, result.toolCalls, result.finish]).toEqual([{ ok: 1 }, undefined, 'stop']);
  });

  it('sends a temperature to OpenAI models that take one, never to reasoning models', async () => {
    for (const [model, expected] of [
      ['gpt-4.1', 0.2],
      ['gpt-5', undefined],
      ['o3-mini', undefined],
    ] as const) {
      const { transport, sent } = replay(okFor.openai);
      await adapterFor('openai', transport).complete(completionInput('text', model));
      const body = (sent[0]?.body ?? {}) as { temperature?: number };
      expect(body.temperature, model).toBe(expected);
    }
  });

  it('refuses before any call: bad model names, colliding or reserved tool names', async () => {
    const { transport, sent } = replay(okFor.openai);
    const adapter = adapterFor('openai', transport);
    const refused = async (promise: Promise<unknown>) => {
      const error = (await failureOf(promise)) as ModelProviderError;
      expect([error.kind, error.retryable]).toEqual(['invalid_request', false]);
    };
    await refused(adapter.complete(completionInput('text', '../../v1/files')));
    await refused(adapter.complete({ ...completionInput('text', 'gpt-5'), maxTokens: 0 }));
    await refused(adapter.complete({ ...completionInput('text', 'gpt-5'), temperature: 3 }));
    await refused(adapter.complete({ ...completionInput('text', 'gpt-5'), messages: [] }));
    await refused(
      adapter.complete({
        ...completionInput('toolCall', 'gpt-5'),
        tools: [EARLY_CHECKIN, { ...EARLY_CHECKIN, name: 'booking_early_checkin.request' }],
      }),
    );
    await refused(
      adapter.complete({
        ...completionInput('toolCall', 'gpt-5'),
        tools: [{ ...EARLY_CHECKIN, name: 'weir.output' }],
      }),
    );
    await refused(
      adapter.complete({
        ...completionInput('toolCall', 'gpt-5'),
        tools: [{ ...EARLY_CHECKIN, name: `a.${'b'.repeat(70)}` }],
      }),
    );
    expect(sent).toHaveLength(0);
  });

  it('Azure refuses to call without an Azure endpoint, so the key never goes elsewhere', async () => {
    for (const endpoint of ['', 'https://evil.example', 'https://169.254.169.254']) {
      const { transport, sent } = replay(okFor.azure);
      const adapter = createModelAdapter('azure', { apiKey: FIXTURE_KEY, transport, endpoint });
      const error = (await failureOf(
        adapter.complete(completionInput('text', 'gpt-5')),
      )) as ModelProviderError;
      expect(error.kind).toBe('invalid_request');
      expect(sent).toHaveLength(0);
    }
  });

  it('Mistral refuses embedding sizes mistral-embed does not produce', async () => {
    const { transport, sent } = replay(okFor.mistral);
    const error = (await failureOf(
      adapterFor('mistral', transport).embed?.(embeddingInput('mistral-embed', 1536)) ??
        Promise.resolve(),
    )) as ModelProviderError;
    expect([error.kind, error.operation]).toEqual(['invalid_request', 'embed']);
    expect(sent).toHaveLength(0);
  });

  it('Anthropic has no embeddings; every other adapter does', () => {
    const { transport } = replay(okFor.openai);
    for (const provider of PROVIDER_IDS) {
      expect(typeof adapterFor(provider, transport).embed).toBe(
        provider === 'anthropic' ? 'undefined' : 'function',
      );
    }
  });

  it('an embedding answer with the wrong number or size of vectors is unknown', async () => {
    const { transport } = replay({
      status: 200,
      headers: {},
      body: { data: [{ index: 0, embedding: [0.1, 0.2, 0.3, 0.4] }], usage: { prompt_tokens: 3 } },
    });
    const error = (await failureOf(
      adapterFor('openai', transport).embed?.(embeddingInput('text-embedding-3-small', 4)) ??
        Promise.resolve(),
    )) as ModelProviderError;
    expect([error.kind, error.retryable]).toEqual(['unknown', true]);
  });

  it('an answer that is not the documented shape is unknown and retryable', async () => {
    for (const provider of PROVIDER_IDS) {
      const { transport } = replay({ status: 200, headers: {}, body: { unexpected: true } });
      const error = (await failureOf(
        adapterFor(provider, transport).complete(completionInput('text', 'gpt-5')),
      )) as ModelProviderError;
      expect([provider, error.kind, error.retryable]).toEqual([provider, 'unknown', true]);
    }
  });

  // A tool the request did not offer is returned under its raw provider name, which never maps to
  // a contract, so the engine blocks the turn (unknownTool) and keeps the paid usage instead of
  // retrying the call as an unreadable answer (review finding, D-127).
  const UNOFFERED: Record<'anthropic' | 'openai' | 'google', unknown> = {
    anthropic: {
      content: [{ type: 'tool_use', id: 't', name: 'refund_issue', input: { amount: 1 } }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 11, output_tokens: 7 },
    },
    openai: {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ function: { name: 'refund_issue', arguments: '{"amount":1}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 11, completion_tokens: 7 },
    },
    google: {
      candidates: [
        {
          content: { parts: [{ functionCall: { name: 'refund_issue', args: { amount: 1 } } }] },
          finishReason: 'STOP',
        },
      ],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
    },
  };
  const UNOFFERED_MODELS = {
    anthropic: 'claude-haiku-5-5',
    openai: 'gpt-5',
    google: 'gemini-2.5-flash',
  } as const;

  it.each(['anthropic', 'openai', 'google'] as const)(
    '%s returns a tool the request did not offer under its raw name, with the usage',
    async (provider) => {
      const { transport } = replay({ status: 200, headers: {}, body: UNOFFERED[provider] });
      const result = await adapterFor(provider, transport).complete(
        completionInput('toolCall', UNOFFERED_MODELS[provider]),
      );
      expect(result.toolCalls).toEqual([{ name: 'refund_issue', args: { amount: 1 } }]);
      expect(result.usage).toEqual({ in: 11, out: 7 });
      expect(result.finish).toBe('tool_calls');
    },
  );
});

describe('transport failures', () => {
  it('a network failure is overloaded and retryable', async () => {
    const down: Transport = async () => {
      throw new TypeError('fetch failed');
    };
    for (const provider of PROVIDER_IDS) {
      const error = (await failureOf(
        adapterFor(provider, down).complete(completionInput('text', 'gpt-5')),
      )) as ModelProviderError;
      expect([error.kind, error.retryable, error.operation]).toEqual([
        'overloaded',
        true,
        'complete',
      ]);
    }
  });

  const hang: Transport = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });

  it('our own timeout is a retryable timeout', async () => {
    const adapter = createModelAdapter('mistral', {
      apiKey: FIXTURE_KEY,
      transport: hang,
      timeoutMs: 20,
    });
    const error = (await failureOf(
      adapter.complete(completionInput('text', 'mistral-small')),
    )) as ModelProviderError;
    expect([error.kind, error.retryable]).toEqual(['timeout', true]);
  });

  it("the caller's abort is rethrown as is, not turned into a provider error", async () => {
    const adapter = createModelAdapter('anthropic', { apiKey: FIXTURE_KEY, transport: hang });
    const controller = new AbortController();
    const reason = new Error('run cancelled');
    const pending = adapter.complete(
      completionInput('text', 'claude-haiku-5-5', controller.signal),
    );
    controller.abort(reason);
    expect(await failureOf(pending)).toBe(reason);
  });

  it('Retry-After as an HTTP date becomes a delay', async () => {
    const { transport } = replay({
      status: 429,
      headers: { 'retry-after': 'Sat, 05 Dec 2026 10:00:30 GMT' },
      body: {},
    });
    const error = (await failureOf(
      adapterFor('openai', transport).complete(completionInput('text', 'gpt-5')),
    )) as ModelProviderError;
    expect(error.retryAfterMs).toBe(30_000);
  });
});

describe('testKey and price()', () => {
  it('runs the D-117 test call over the same transport', async () => {
    for (const provider of PROVIDER_IDS) {
      const { transport, sent } = replay({ status: 200, headers: {}, body: { data: [] } });
      await adapterFor(provider, transport).testKey(FIXTURE_KEY);
      expect(sent[0]?.method).toBe('GET');
      expect(sent[0]?.url).not.toContain(FIXTURE_KEY);
    }
  });

  it('price() reads the price list in force', () => {
    const { transport } = replay({ status: 200, headers: {}, body: {} });
    expect(adapterFor('anthropic', transport).price('claude-opus-5-5')).toMatchObject({
      inPer1k: 0.012,
      outPer1k: 0.06,
    });
    expect(() => adapterFor('anthropic', transport).price('claude-2')).toThrow(
      'has no price on the price list',
    );
  });

  it('an unpriced model still answers, with a null cost', async () => {
    const { transport } = replay(okFor.openai);
    const result = await adapterFor('openai', transport).complete(
      completionInput('text', 'gpt-4.1'),
    );
    expect(result.costMicroPence).toBeNull();
    expect(result.usage).toEqual({ in: 29, out: 150 });
  });
});
