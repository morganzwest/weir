// The model price list (SPEC §10 `priced_models`, D-118). Global reference data, not tenant data:
// the table has no org_id and no row level security, and weir_app may only read it. This is the
// documented exception to "every query goes through withTenant()" (D-118, as api_key_lookup in
// api-key-lookup.ts): engines and the console read prices before, and independently of, any tenant.
// The providers package turns these rows into a price book (`priceBookFrom`, `cachedPriceBook`).

import { asc } from 'drizzle-orm';
import { appDatabase } from './client';
import type { PricedModelId } from './ids';
import { pricedModels } from './schema/priced-models';

/** One price list row. Prices are exact decimal strings of GBP per 1,000 tokens. */
export interface PricedModelRow {
  id: PricedModelId;
  provider: string;
  model: string;
  kind: string;
  inPer1kGbp: string;
  outPer1kGbp: string;
  /** ISO 8601 UTC. */
  effectiveFrom: string;
}

/** Every price list row, oldest first per model (history included). Read-only. */
export async function listPricedModels(): Promise<PricedModelRow[]> {
  const db = await appDatabase();
  return db
    .select({
      id: pricedModels.id,
      provider: pricedModels.provider,
      model: pricedModels.model,
      kind: pricedModels.kind,
      inPer1kGbp: pricedModels.inPer1kGbp,
      outPer1kGbp: pricedModels.outPer1kGbp,
      effectiveFrom: pricedModels.effectiveFrom,
    })
    .from(pricedModels)
    .orderBy(asc(pricedModels.provider), asc(pricedModels.model), asc(pricedModels.effectiveFrom));
}
