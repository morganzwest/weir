// The model price list (SPEC §10 `priced_models`, D-118). A global reference table: no `org_id`,
// no row level security, read by every tenant. `weir_app` may only SELECT; platform admins
// maintain prices with reviewed migrations that insert a new row with a later `effective_from`, so
// the price behind any past cost stays on record. Grants are hand-written in migrations/0011_*.sql.
//
// Prices are GBP per 1,000 tokens with 8 decimal places: exactly one micro-penny, so they convert
// to integer micro-pence without floating point (D-99, D-118).

import { sql } from 'drizzle-orm';
import { check, numeric, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { PricedModelId } from '../ids';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';

const PROVIDERS = `'anthropic', 'openai', 'google', 'mistral', 'azure'`;

/** Model list prices, versioned by `effective_from` (D-118). Global: no RLS, SELECT only. */
export const pricedModels = pgTable(
  'priced_models',
  {
    id: text('id').$type<PricedModelId>().primaryKey(),
    /** PROVIDER_IDS in @weir/schemas. */
    provider: text('provider').notNull(),
    /** The provider's model name (for Azure OpenAI, the deployment name). */
    model: text('model').notNull(),
    /** `chat` or `embedding` (embeddings have no output price). */
    kind: text('kind').notNull().default('chat'),
    /** GBP per 1,000 input tokens, as an exact decimal string. */
    inPer1kGbp: numeric('in_per_1k_gbp', { precision: 12, scale: 8 }).notNull(),
    /** GBP per 1,000 output tokens, as an exact decimal string. */
    outPer1kGbp: numeric('out_per_1k_gbp', { precision: 12, scale: 8 }).notNull(),
    effectiveFrom: isoTimestamp('effective_from').notNull(),
    ...timestamps(),
  },
  (t) => [
    idCheck('priced_models_id_check', 'id', 'prm'),
    uniqueIndex('priced_models_provider_model_from_unique').on(
      t.provider,
      t.model,
      t.effectiveFrom,
    ),
    check('priced_models_provider_check', sql.raw(`"provider" in (${PROVIDERS})`)),
    check('priced_models_model_check', sql.raw(`"model" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'`)),
    check('priced_models_kind_check', sql`${t.kind} in ('chat', 'embedding')`),
    check(
      'priced_models_price_check',
      sql`${t.inPer1kGbp} >= 0 and ${t.outPer1kGbp} >= 0 and (${t.kind} = 'chat' or ${t.outPer1kGbp} = 0)`,
    ),
  ],
);
