// Provider metrics (T8.1, NFR-10, CONVENTIONS §12, D-176): call duration by outcome, tokens and
// cost per provider and model, for the Providers dashboard and the provider error-rate alert.
// Labels are bounded (provider, model, operation, outcome, direction): never content or tenant IDs.

import { beforeEach, describe, expect, it, vi } from 'vitest';

type Recorded = { name: string; value: number; attrs: Record<string, unknown> };
const recorded: Recorded[] = [];

vi.mock('@weir/telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@weir/telemetry')>();
  const instrument = (name: string) => {
    const add = (value: number, attrs: Record<string, unknown> = {}) =>
      recorded.push({ name, value, attrs });
    return { add, record: add };
  };
  return {
    ...actual,
    getMeter: () => ({ createCounter: instrument, createHistogram: instrument }),
  };
});

const { createModelAdapter } = await import('./adapters');
const { SEEDED_PRICES } = await import('./fixtures/price-list');
const { default: anthropic } = await import('./fixtures/wire/anthropic.json', {
  with: { type: 'json' },
});
const { completionInput, embeddingInput, FIXTURE_KEY } = await import('./fixtures/wire/inputs');
const { default: openai } = await import('./fixtures/wire/openai.json', {
  with: { type: 'json' },
});
const { priceBookFrom } = await import('./pricing');

type Fixture = { cases: { name: string; response: unknown }[] };
const answer = (name: string, fixture: Fixture) => async () => {
  const { status, headers, body } = (fixture.cases.find((c) => c.name === name)?.response ??
    {}) as { status: number; headers: Record<string, string>; body: unknown };
  return new Response(JSON.stringify(body), { status, headers });
};

const prices = priceBookFrom(SEEDED_PRICES);
const now = () => new Date('2026-12-05T10:00:00Z');
const named = (name: string) => recorded.filter((r) => r.name === name);

beforeEach(() => {
  recorded.length = 0;
});

describe('provider metrics', () => {
  it('a completion records its duration, tokens in and out, and cost in pence', async () => {
    const adapter = createModelAdapter('anthropic', {
      apiKey: FIXTURE_KEY,
      prices,
      now,
      transport: answer('toolCall', anthropic),
    });
    await adapter.complete(completionInput('toolCall', 'claude-sonnet-5-5'));

    const [duration] = named('weir_provider_duration_ms');
    expect(duration?.attrs).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      operation: 'complete',
      outcome: 'ok',
    });
    expect(duration?.value).toBeGreaterThanOrEqual(0);
    expect(named('weir_agent_tokens_total')).toEqual([
      {
        name: 'weir_agent_tokens_total',
        value: 412,
        attrs: { provider: 'anthropic', model: 'claude-sonnet-5-5', direction: 'in' },
      },
      {
        name: 'weir_agent_tokens_total',
        value: 64,
        attrs: { provider: 'anthropic', model: 'claude-sonnet-5-5', direction: 'out' },
      },
    ]);
    expect(named('weir_agent_cost_pence_total')).toEqual([
      {
        name: 'weir_agent_cost_pence_total',
        value: 0.15408,
        attrs: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
      },
    ]);
  });

  it('an embedding records input tokens only', async () => {
    const adapter = createModelAdapter('openai', {
      apiKey: FIXTURE_KEY,
      prices,
      now,
      transport: answer('embed', openai),
    });
    await adapter.embed?.(embeddingInput('text-embedding-3-small', 4));
    expect(named('weir_provider_duration_ms')[0]?.attrs).toMatchObject({
      operation: 'embed',
      outcome: 'ok',
    });
    expect(named('weir_agent_tokens_total')).toEqual([
      {
        name: 'weir_agent_tokens_total',
        value: 19,
        attrs: { provider: 'openai', model: 'text-embedding-3-small', direction: 'in' },
      },
    ]);
  });

  it('a failure records the error kind as the outcome and no tokens', async () => {
    const adapter = createModelAdapter('openai', {
      apiKey: FIXTURE_KEY,
      prices,
      now,
      transport: answer('rateLimited', openai),
    });
    await expect(adapter.complete(completionInput('text', 'gpt-5-mini'))).rejects.toMatchObject({
      kind: 'rate_limit',
    });
    expect(named('weir_provider_duration_ms').map((r) => r.attrs)).toEqual([
      { provider: 'openai', model: 'gpt-5-mini', operation: 'complete', outcome: 'rate_limit' },
    ]);
    expect(named('weir_agent_tokens_total')).toEqual([]);
    expect(named('weir_agent_cost_pence_total')).toEqual([]);
  });
});
