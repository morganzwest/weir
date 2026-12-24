// Model prices and cost in integer micro-pence (SPEC §10 `priced_models`, D-99, D-118).
//
// Prices arrive as exact decimal strings of GBP per 1,000 tokens (numeric(12,8)): eight decimal
// places of a pound are exactly one micro-penny (1 GBP = 100 p = 100,000,000 micro-pence), so they
// become integers without floating point. A call costs
//   ceil((tokensIn × inMicroPencePer1k + tokensOut × outMicroPencePer1k) / 1000)
// computed in BigInt and rounded up, so budgets never under-count.

import { PROVIDER_IDS, PROVIDER_LABELS, ProviderError, type ProviderId } from '@weir/schemas';

export const PRICED_MODEL_KINDS = ['chat', 'embedding'] as const;
export type PricedModelKind = (typeof PRICED_MODEL_KINDS)[number];

/** A `priced_models` row as `listPricedModels()` returns it (@weir/db). */
export interface PriceRow {
  provider: string;
  model: string;
  kind: string;
  inPer1kGbp: string;
  outPer1kGbp: string;
  /** ISO 8601. */
  effectiveFrom: string;
}

/** A model's price at a moment. `inPer1k` and `outPer1k` are GBP (SPEC §7.4 `price()`). */
export interface ModelPrice {
  provider: ProviderId;
  model: string;
  kind: PricedModelKind;
  inPer1k: number;
  outPer1k: number;
  inMicroPencePer1k: number;
  outMicroPencePer1k: number;
  effectiveFrom: string;
}

/** No price is on the list for this model (D-118). The model name is configuration, not PII. */
export class UnpricedModelError extends ProviderError {
  readonly provider: ProviderId;
  readonly model: string;

  constructor(provider: ProviderId, model: string) {
    super(`${PROVIDER_LABELS[provider]} model ${model} has no price on the price list.`);
    this.provider = provider;
    this.model = model;
  }
}

const GBP_DECIMAL = /^(\d{1,4})(?:\.(\d{1,8}))?$/;
const MICRO_PENCE_PER_GBP = 100_000_000;

/** Exact GBP decimal string (up to 8 places) to integer micro-pence. Throws on anything else. */
export function gbpToMicroPence(decimal: string): number {
  const match = GBP_DECIMAL.exec(decimal.trim());
  if (!match) throw new RangeError('Not a GBP amount with up to 8 decimal places.');
  const [, pounds = '0', fraction = ''] = match;
  return Number(pounds) * MICRO_PENCE_PER_GBP + Number(fraction.padEnd(8, '0'));
}

const tokens = (value: number | undefined) => BigInt(Math.max(0, Math.trunc(value ?? 0)));

/**
 * Cost of a call in integer micro-pence, rounded up. D-325: of the input tokens, prompt cache
 * reads cost a tenth of the input price and cache writes a quarter more (Anthropic's multipliers);
 * a provider that reports neither pays the input price for all of them.
 */
export function costMicroPence(
  usage: { in: number; out?: number; cacheRead?: number; cacheWrite?: number },
  price: Pick<ModelPrice, 'inMicroPencePer1k' | 'outMicroPencePer1k'>,
): number {
  const tokensIn = tokens(usage.in);
  const atMost = (value: bigint, limit: bigint) => (value < limit ? value : limit);
  const read = atMost(tokens(usage.cacheRead), tokensIn);
  const left = tokensIn - read;
  const write = atMost(tokens(usage.cacheWrite), left);
  const plain = left - write;
  const inPrice = BigInt(price.inMicroPencePer1k);
  // In tenths of a micro-penny per 1,000 tokens: plain ×10, read ×1, write ×12.5 (25/2).
  const tenths =
    plain * inPrice * 10n +
    read * inPrice +
    (write * inPrice * 25n + 1n) / 2n +
    tokens(usage.out) * BigInt(price.outMicroPencePer1k) * 10n;
  return Number((tenths + 9_999n) / 10_000n);
}

export interface PriceBook {
  /** The price in force at `at` (default now), or null when the model is not on the list. */
  find(provider: ProviderId, model: string, at?: Date): ModelPrice | null;
  /** As `find`, but throws UnpricedModelError. */
  price(provider: ProviderId, model: string, at?: Date): ModelPrice;
  /** The models with a price in force at `at`, sorted, optionally of one provider or kind. */
  models(filter?: { provider?: ProviderId; kind?: PricedModelKind; at?: Date }): ModelPrice[];
}

const isProvider = (value: string): value is ProviderId =>
  (PROVIDER_IDS as readonly string[]).includes(value);
const isKind = (value: string): value is PricedModelKind =>
  (PRICED_MODEL_KINDS as readonly string[]).includes(value);

function toPrice(row: PriceRow): ModelPrice {
  if (!isProvider(row.provider) || !isKind(row.kind)) {
    throw new RangeError('Unknown provider or kind on the price list.');
  }
  const effective = Date.parse(row.effectiveFrom);
  if (Number.isNaN(effective)) throw new RangeError('Unreadable effective_from on the price list.');
  const inMicroPencePer1k = gbpToMicroPence(row.inPer1kGbp);
  const outMicroPencePer1k = gbpToMicroPence(row.outPer1kGbp);
  return {
    provider: row.provider,
    model: row.model,
    kind: row.kind,
    inPer1k: inMicroPencePer1k / MICRO_PENCE_PER_GBP,
    outPer1k: outMicroPencePer1k / MICRO_PENCE_PER_GBP,
    inMicroPencePer1k,
    outMicroPencePer1k,
    effectiveFrom: new Date(effective).toISOString(),
  };
}

/** A price book over price list rows (history included). Throws on a malformed row. */
export function priceBookFrom(rows: readonly PriceRow[]): PriceBook {
  const byModel = new Map<string, ModelPrice[]>();
  for (const row of rows) {
    const price = toPrice(row);
    const key = `${price.provider}\u0000${price.model}`;
    const list = byModel.get(key) ?? [];
    list.push(price);
    byModel.set(key, list);
  }
  for (const list of byModel.values()) {
    list.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  }
  const inForce = (list: readonly ModelPrice[], at: Date): ModelPrice | null => {
    const instant = at.toISOString();
    let found: ModelPrice | null = null;
    for (const price of list) {
      if (price.effectiveFrom <= instant) found = price;
    }
    return found;
  };
  const find = (provider: ProviderId, model: string, at: Date = new Date()) =>
    inForce(byModel.get(`${provider}\u0000${model}`) ?? [], at);
  return {
    find,
    price(provider, model, at) {
      const price = find(provider, model, at);
      if (!price) throw new UnpricedModelError(provider, model);
      return price;
    },
    models(filter = {}) {
      const at = filter.at ?? new Date();
      const result: ModelPrice[] = [];
      for (const list of byModel.values()) {
        const price = inForce(list, at);
        if (!price) continue;
        if (filter.provider && price.provider !== filter.provider) continue;
        if (filter.kind && price.kind !== filter.kind) continue;
        result.push(price);
      }
      return result.sort(
        (a, b) =>
          PROVIDER_IDS.indexOf(a.provider) - PROVIDER_IDS.indexOf(b.provider) ||
          a.model.localeCompare(b.model),
      );
    },
  };
}

/**
 * The conservative charge for a chat call whose cost is unknown (an unpriced model, D-129): the
 * usage at the highest input and the highest output price of any chat model in force at `at`, so
 * a daily budget never counts the call as free. Null when no chat model has a price.
 */
export function ceilingCostMicroPence(
  book: PriceBook,
  usage: { in: number; out?: number },
  at?: Date,
): number | null {
  const chat = book.models({ kind: 'chat', ...(at ? { at } : {}) });
  if (chat.length === 0) return null;
  return costMicroPence(usage, {
    inMicroPencePer1k: Math.max(...chat.map((p) => p.inMicroPencePer1k)),
    outMicroPencePer1k: Math.max(...chat.map((p) => p.outMicroPencePer1k)),
  });
}

/** An empty price book: every model is unpriced (costs are null). */
export const emptyPriceBook = (): PriceBook => priceBookFrom([]);

export interface CachedPriceBookOptions {
  /** How long a loaded list is used before the next read. Default 5 minutes (D-118). */
  ttlMs?: number;
  now?: () => Date;
}

export interface CachedPriceBook {
  /** The price book, reloading when older than the TTL; keeps the last good list if a reload fails. */
  get(): Promise<PriceBook>;
  /** Forget the loaded list (after a price migration, in tests). */
  invalidate(): void;
}

/** Caches `load()` (for example `listPricedModels` from @weir/db) for `ttlMs`. */
export function cachedPriceBook(
  load: () => Promise<readonly PriceRow[]>,
  options: CachedPriceBookOptions = {},
): CachedPriceBook {
  const ttlMs = options.ttlMs ?? 300_000;
  const now = options.now ?? (() => new Date());
  let book: PriceBook | undefined;
  let loadedAt = 0;
  let pending: Promise<PriceBook> | undefined;
  return {
    async get() {
      const at = now().getTime();
      if (book && at - loadedAt < ttlMs) return book;
      pending ??= load()
        .then((rows) => {
          book = priceBookFrom(rows);
          loadedAt = at;
          return book;
        })
        .catch((error: unknown) => {
          if (book) return book;
          throw error;
        })
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
    invalidate() {
      book = undefined;
      loadedAt = 0;
    },
  };
}
