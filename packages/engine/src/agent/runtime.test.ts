// callModel's unknown-cost rule (D-129): a model call whose adapter reports no cost is charged at
// the price list's ceiling and marked, so budgets never count it as free.

import type { OrgId } from '@weir/db';
import { fakeModelAdapter, type PriceRow, priceBookFrom } from '@weir/providers';
import { describe, expect, it } from 'vitest';
import { callModel } from './runtime';

const ORG = 'org_01h455vb4pex5vsknk084sn02q' as OrgId;

const row = (overrides: Partial<PriceRow>): PriceRow => ({
  provider: 'openai',
  model: 'gpt-5',
  kind: 'chat',
  inPer1kGbp: '0.001',
  outPer1kGbp: '0.008',
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

const prices = priceBookFrom([
  row({}),
  row({
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    inPer1kGbp: '0.012',
    outPer1kGbp: '0.06',
  }),
]);

const request = {
  system: 'Be brief.',
  messages: [{ role: 'user' as const, content: 'Hello' }],
  temperature: 0,
  maxTokens: 100,
  signal: new AbortController().signal,
};

const answer = { text: 'Hi', usage: { in: 1000, out: 1000 }, raw: {} };

const deps = (withPrices: boolean) => ({
  keys: { resolve: async () => null },
  adapters: (provider: 'openai' | 'anthropic' | 'google' | 'mistral' | 'azure') =>
    fakeModelAdapter(provider, { script: [answer], ...(withPrices ? { prices } : {}) }),
  fakeProviders: true,
  ...(withPrices ? { prices: async () => prices } : {}),
});

describe('callModel cost (D-129)', () => {
  it('keeps the adapter cost of a priced model', async () => {
    const result = await callModel(
      { provider: 'openai', model: 'gpt-5' },
      request,
      ORG,
      deps(true),
    );
    // 1,000 in at £0.001 (100,000 µp) + 1,000 out at £0.008 (800,000 µp).
    expect(result.costMicroPence).toBe(900_000);
    expect(result.costUnknown).toBe(false);
  });

  it('charges an unpriced model at the ceiling price and marks the cost unknown', async () => {
    const result = await callModel(
      { provider: 'openai', model: 'gpt-5-mini' },
      request,
      ORG,
      deps(true),
    );
    // 1,000 in at £0.012 (1,200,000 µp) + 1,000 out at £0.06 (6,000,000 µp).
    expect(result.costMicroPence).toBe(7_200_000);
    expect(result.costUnknown).toBe(true);
  });

  it('marks the cost unknown when there is no price list at all', async () => {
    const result = await callModel(
      { provider: 'openai', model: 'gpt-5' },
      request,
      ORG,
      deps(false),
    );
    expect(result.costMicroPence).toBe(0);
    expect(result.costUnknown).toBe(true);
  });
});
