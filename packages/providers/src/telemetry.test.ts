// Provider spans (D-118, NFR-10, golden rule 8): token attributes and cost on `provider.complete`
// and `provider.embed`, the error kind on failures, and never the prompt, the system prompt, the
// completion, tool arguments or the key.

import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import { initTelemetry } from '@weir/telemetry';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createModelAdapter } from './adapters';
import { SEEDED_PRICES } from './fixtures/price-list';
import anthropic from './fixtures/wire/anthropic.json' with { type: 'json' };
import { completionInput, embeddingInput, FIXTURE_KEY } from './fixtures/wire/inputs';
import openai from './fixtures/wire/openai.json' with { type: 'json' };
import { priceBookFrom } from './pricing';
import type { Transport } from './transport';

const exporter = new InMemorySpanExporter();
const processor = new SimpleSpanProcessor({ exporter });
const telemetry = initTelemetry('weir-providers-test', {
  spanProcessors: [processor],
  metricReaders: [],
});

afterAll(() => telemetry.shutdown());
beforeEach(() => exporter.reset());

const finished = async () => {
  await processor.forceFlush();
  return exporter.getFinishedSpans();
};

const answer =
  (name: string, fixture: { cases: { name: string; response: unknown }[] }): Transport =>
  async () => {
    const { status, headers, body } = (fixture.cases.find((c) => c.name === name)?.response ??
      {}) as {
      status: number;
      headers: Record<string, string>;
      body: unknown;
    };
    return new Response(JSON.stringify(body), { status, headers });
  };

const prices = priceBookFrom(SEEDED_PRICES);
const now = () => new Date('2026-12-05T10:00:00Z');

/** Every text the spans must never carry. */
const SECRET_TEXTS = [
  FIXTURE_KEY,
  'NQG-1042',
  'Can I check in',
  'Quayside Apartments',
  'I will ask housekeeping',
  'Check-in is from',
  'broken kettle',
];

function expectNoContent(attributes: Record<string, unknown>) {
  const text = JSON.stringify(attributes);
  for (const secret of SECRET_TEXTS) expect(text).not.toContain(secret);
}

describe('provider spans', () => {
  it('provider.complete carries model, limits, tokens, finish, tool counts and cost only', async () => {
    const adapter = createModelAdapter('anthropic', {
      apiKey: FIXTURE_KEY,
      prices,
      now,
      transport: answer('toolCall', anthropic),
    });
    await adapter.complete(completionInput('toolCall', 'claude-sonnet-5-5'));
    const [span] = await finished();
    expect(span?.name).toBe('provider.complete');
    expect(span?.kind).toBe(SpanKind.CLIENT);
    expect(span?.attributes).toEqual({
      'weir.provider': 'anthropic',
      'gen_ai.system': 'anthropic',
      'gen_ai.request.model': 'claude-sonnet-5-5',
      'gen_ai.request.max_tokens': 512,
      'gen_ai.request.temperature': 0.2,
      'weir.provider.tools': 1,
      'weir.provider.json_output': 0,
      'http.response.status_code': 200,
      'gen_ai.usage.input_tokens': 412,
      'gen_ai.usage.output_tokens': 64,
      'gen_ai.response.finish_reasons': ['tool_calls'],
      'weir.provider.tool_calls': 1,
      'weir.cost_micro_pence': 154_080,
    });
    expectNoContent(span?.attributes ?? {});
    expect(JSON.stringify(span?.events ?? [])).not.toContain('NQG-1042');
  });

  it('provider.embed carries input count, dimensions, tokens and cost', async () => {
    const adapter = createModelAdapter('openai', {
      apiKey: FIXTURE_KEY,
      prices,
      now,
      transport: answer('embed', openai),
    });
    await adapter.embed?.(embeddingInput('text-embedding-3-small', 4));
    const [span] = await finished();
    expect(span?.name).toBe('provider.embed');
    expect(span?.attributes).toMatchObject({
      'gen_ai.system': 'openai',
      'weir.provider.inputs': 2,
      'weir.provider.dimensions': 4,
      'gen_ai.usage.input_tokens': 19,
      'weir.cost_micro_pence': 31,
    });
    expect(JSON.stringify(span?.attributes)).not.toContain('Check-in');
  });

  it('a failure records the error kind and fixed copy, never the provider text', async () => {
    const adapter = createModelAdapter('openai', {
      apiKey: FIXTURE_KEY,
      prices,
      now,
      transport: answer('auth', openai),
    });
    await expect(adapter.complete(completionInput('text', 'gpt-5-mini'))).rejects.toMatchObject({
      kind: 'auth',
    });
    const [span] = await finished();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['error.type']).toBe('auth');
    expect(span?.attributes['http.response.status_code']).toBe(401);
    const recorded = JSON.stringify({ status: span?.status, events: span?.events });
    expect(recorded).not.toContain('Incorrect API key');
    expect(recorded).not.toContain('sk-fixt');
    expectNoContent(span?.attributes ?? {});
  });
});
