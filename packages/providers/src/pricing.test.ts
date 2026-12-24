// Prices and cost in integer micro-pence (SPEC §10 `priced_models`, D-99, D-118).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROVIDER_IDS, PROVIDER_MODELS } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { SEEDED_PRICES } from './fixtures/price-list';
import {
  cachedPriceBook,
  ceilingCostMicroPence,
  costMicroPence,
  emptyPriceBook,
  gbpToMicroPence,
  type PriceRow,
  priceBookFrom,
  UnpricedModelError,
} from './pricing';

const row = (overrides: Partial<PriceRow> = {}): PriceRow => ({
  provider: 'openai',
  model: 'gpt-5',
  kind: 'chat',
  inPer1kGbp: '0.00100000',
  outPer1kGbp: '0.00800000',
  effectiveFrom: '2026-12-01T00:00:00.000Z',
  ...overrides,
});

describe('gbpToMicroPence', () => {
  it('converts exact GBP decimals to integer micro-pence (1 GBP = 100,000,000)', () => {
    expect(gbpToMicroPence('0.0024')).toBe(240_000);
    expect(gbpToMicroPence('0.00240000')).toBe(240_000);
    expect(gbpToMicroPence('0.000016')).toBe(1_600);
    expect(gbpToMicroPence('0.00000001')).toBe(1);
    expect(gbpToMicroPence('1')).toBe(100_000_000);
    expect(gbpToMicroPence('12.5')).toBe(1_250_000_000);
    expect(gbpToMicroPence('0')).toBe(0);
  });

  it('refuses anything that is not an exact amount', () => {
    for (const bad of ['', '-1', '0.000000001', '1e-5', 'abc', '10000', '.5']) {
      expect(() => gbpToMicroPence(bad)).toThrow(RangeError);
    }
  });
});

describe('costMicroPence', () => {
  const sonnet = { inMicroPencePer1k: 240_000, outMicroPencePer1k: 1_200_000 };

  it('prices input and output tokens per 1,000', () => {
    // 31 × 240,000 / 1000 + 27 × 1,200,000 / 1000 = 7,440 + 32,400
    expect(costMicroPence({ in: 31, out: 27 }, sonnet)).toBe(39_840);
    expect(costMicroPence({ in: 1000, out: 1000 }, sonnet)).toBe(1_440_000);
  });

  it('rounds the total up, never down, so budgets never under-count', () => {
    const embed = { inMicroPencePer1k: 1_600, outMicroPencePer1k: 0 };
    expect(costMicroPence({ in: 19 }, embed)).toBe(31); // 30.4
    expect(costMicroPence({ in: 1 }, { inMicroPencePer1k: 1, outMicroPencePer1k: 0 })).toBe(1);
    expect(costMicroPence({ in: 0, out: 0 }, sonnet)).toBe(0);
  });

  it('stays exact for large counts and ignores negative or fractional tokens', () => {
    expect(costMicroPence({ in: 10_000_000, out: 2_000_000 }, sonnet)).toBe(4_800_000_000);
    expect(costMicroPence({ in: -5, out: 1.9 }, sonnet)).toBe(1_200);
  });
});

describe('priceBookFrom', () => {
  it('finds the price in force at a moment, keeping history', () => {
    const book = priceBookFrom([
      row({ effectiveFrom: '2027-03-01T00:00:00Z', inPer1kGbp: '0.0009' }),
      row(),
    ]);
    expect(book.find('openai', 'gpt-5', new Date('2026-11-30T23:59:59Z'))).toBeNull();
    expect(book.find('openai', 'gpt-5', new Date('2027-02-28T00:00:00Z'))?.inMicroPencePer1k).toBe(
      100_000,
    );
    expect(book.find('openai', 'gpt-5', new Date('2027-03-01T00:00:00Z'))?.inMicroPencePer1k).toBe(
      90_000,
    );
    expect(book.price('openai', 'gpt-5', new Date('2027-01-01T00:00:00Z'))).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      kind: 'chat',
      inPer1k: 0.001,
      outPer1k: 0.008,
      inMicroPencePer1k: 100_000,
      outMicroPencePer1k: 800_000,
      effectiveFrom: '2026-12-01T00:00:00.000Z',
    });
  });

  it('throws UnpricedModelError for a model without a price, naming no customer data', () => {
    const book = priceBookFrom([row()]);
    expect(() => book.price('azure', 'my-deployment')).toThrow(UnpricedModelError);
    expect(() => book.price('azure', 'my-deployment')).toThrow(
      'Azure OpenAI model my-deployment has no price on the price list.',
    );
    expect(book.find('openai', 'gpt-4o')).toBeNull();
  });

  it('lists the models in force, by provider order then name, filtered', () => {
    const book = priceBookFrom(SEEDED_PRICES);
    const at = new Date('2026-12-05T00:00:00Z');
    expect(book.models({ provider: 'anthropic', at }).map((p) => p.model)).toEqual([
      'claude-haiku-5-5',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    expect(book.models({ kind: 'embedding', at }).map((p) => `${p.provider}:${p.model}`)).toEqual([
      'openai:text-embedding-3-small',
      'google:gemini-embedding-001',
      'mistral:mistral-embed',
      'azure:text-embedding-3-small',
    ]);
    expect(book.models({ at: new Date('2026-01-01T00:00:00Z') })).toEqual([]);
  });

  it('refuses malformed rows', () => {
    expect(() => priceBookFrom([row({ provider: 'cohere' })])).toThrow(RangeError);
    expect(() => priceBookFrom([row({ kind: 'image' })])).toThrow(RangeError);
    expect(() => priceBookFrom([row({ inPer1kGbp: 'free' })])).toThrow(RangeError);
    expect(() => priceBookFrom([row({ effectiveFrom: 'soon' })])).toThrow(RangeError);
  });
});

describe('the seeded price list (migration 0011)', () => {
  it('matches the migration row for row', () => {
    const sql = readFileSync(
      fileURLToPath(new URL('../../db/migrations/0011_priced_models.sql', import.meta.url)),
      'utf8',
    );
    const seeded = [
      ...sql.matchAll(
        /\('prm_[0-9a-z]{26}', '(\w+)', '([^']+)', '(\w+)', ([0-9.]+), ([0-9.]+), '([^']+)'\)/g,
      ),
    ].map(([, provider, model, kind, inPer1kGbp, outPer1kGbp, effectiveFrom]) => ({
      provider,
      model,
      kind,
      inPer1kGbp,
      outPer1kGbp,
      effectiveFrom,
    }));
    expect(seeded).toEqual(SEEDED_PRICES);
  });

  it('prices every model the console offers today (PROVIDER_MODELS)', () => {
    const book = priceBookFrom(SEEDED_PRICES);
    const at = new Date('2026-12-05T00:00:00Z');
    for (const provider of PROVIDER_IDS) {
      for (const model of PROVIDER_MODELS[provider]) {
        expect(book.find(provider, model, at)?.kind, `${provider} ${model}`).toBe('chat');
      }
    }
  });

  it('has an embedding model for every provider that offers embeddings', () => {
    const book = priceBookFrom(SEEDED_PRICES);
    const at = new Date('2026-12-05T00:00:00Z');
    const embedders = new Set(book.models({ kind: 'embedding', at }).map((p) => p.provider));
    expect([...embedders].sort()).toEqual(['azure', 'google', 'mistral', 'openai']);
  });
});

describe('cachedPriceBook', () => {
  it('loads once per TTL and reloads after it', async () => {
    let now = new Date('2026-12-05T10:00:00Z');
    const load = vi.fn(async () => [row()]);
    const cache = cachedPriceBook(load, { ttlMs: 60_000, now: () => now });
    const [a, b] = await Promise.all([cache.get(), cache.get()]);
    expect(a).toBe(b);
    expect(load).toHaveBeenCalledTimes(1);
    now = new Date('2026-12-05T10:00:59Z');
    await cache.get();
    expect(load).toHaveBeenCalledTimes(1);
    now = new Date('2026-12-05T10:01:00Z');
    await cache.get();
    expect(load).toHaveBeenCalledTimes(2);
    cache.invalidate();
    await cache.get();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('keeps the last good list when a reload fails, and fails when it never loaded', async () => {
    let now = new Date('2026-12-05T10:00:00Z');
    let fail = false;
    const cache = cachedPriceBook(
      async () => {
        if (fail) throw new Error('database unavailable');
        return [row()];
      },
      { ttlMs: 1_000, now: () => now },
    );
    const first = await cache.get();
    fail = true;
    now = new Date('2026-12-05T10:00:05Z');
    expect(await cache.get()).toBe(first);
    const empty = cachedPriceBook(async () => {
      throw new Error('database unavailable');
    });
    await expect(empty.get()).rejects.toThrow('database unavailable');
  });
});

describe('ceilingCostMicroPence (D-129)', () => {
  it('charges an unknown cost at the highest chat input and output prices in force', () => {
    const book = priceBookFrom([
      row({ model: 'gpt-5', inPer1kGbp: '0.001', outPer1kGbp: '0.008' }),
      row({
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        inPer1kGbp: '0.012',
        outPer1kGbp: '0.006',
      }),
      row({
        model: 'text-embedding-3-small',
        kind: 'embedding',
        inPer1kGbp: '9',
        outPer1kGbp: '0',
      }),
      row({
        model: 'gpt-6',
        inPer1kGbp: '1',
        outPer1kGbp: '1',
        effectiveFrom: '2027-01-01T00:00:00.000Z',
      }),
    ]);
    const at = new Date('2026-12-05T10:00:00.000Z');
    // 1,000 in at £0.012 (1,200,000 µp) + 1,000 out at £0.008 (800,000 µp).
    expect(ceilingCostMicroPence(book, { in: 1000, out: 1000 }, at)).toBe(2_000_000);
    expect(ceilingCostMicroPence(book, { in: 0, out: 0 }, at)).toBe(0);
  });

  it('is null when the price list has no chat model at all', () => {
    expect(ceilingCostMicroPence(emptyPriceBook(), { in: 10, out: 10 })).toBeNull();
  });
});

describe('costMicroPence with prompt caching (D-325)', () => {
  const price = { inMicroPencePer1k: 240_000, outMicroPencePer1k: 1_200_000 };
  it('prices cache reads at a tenth and cache writes at a quarter more than input', () => {
    // 1,000 plain = 240,000; 1,000 read = 24,000; 1,000 written = 300,000.
    expect(costMicroPence({ in: 3_000, cacheRead: 1_000, cacheWrite: 1_000 }, price)).toBe(564_000);
    expect(costMicroPence({ in: 1_000 }, price)).toBe(240_000);
  });
  it('never counts more cached tokens than input tokens', () => {
    expect(costMicroPence({ in: 1_000, cacheRead: 5_000, cacheWrite: 5_000 }, price)).toBe(24_000);
  });
});
