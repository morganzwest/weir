// Billing tables (T7.9, SPEC FR-120, §10 `usage_counters`, D-42, D-159).
// - `usage_counters`: one row per organisation and calendar month (in the organisation's time
//   zone), rewritten by the nightly `usage.rollup` job from the events, runs, steps, turns and
//   ledger of every workspace. The console only reads it.
// - `invoices`: manual records in v1 (Stripe is out of scope, §11), written by the ops script
//   `pnpm --filter @weir/core invoice:record`; the Billing tab lists them.
// Row level security and grants are hand-written in the migration.

import { sql } from 'drizzle-orm';
import { bigint, check, index, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import type { OrgId } from '../ids';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations } from './core';

export const usageCounters = pgTable(
  'usage_counters',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** Calendar month `YYYY-MM` in the organisation's time zone. */
    period: text('period').notNull(),
    /** Events received (accepted or blocked), test traffic excluded. */
    events: bigint('events', { mode: 'number' }).notNull().default(0),
    /** Runs created, test runs excluded. */
    runs: bigint('runs', { mode: 'number' }).notNull().default(0),
    /** Step executions of those runs (memoised replays excluded). */
    steps: bigint('steps', { mode: 'number' }).notNull().default(0),
    /** Model tokens (in and out) of flow agent steps and agent turns. */
    tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
    /** Size of every ledger entry of the organisation at the time of the roll-up, in bytes. */
    ledgerBytes: bigint('ledger_bytes', { mode: 'number' }).notNull().default(0),
    computedAt: isoTimestamp('computed_at').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'usage_counters_pkey', columns: [t.orgId, t.period] }),
    idCheck('usage_counters_org_id_check', 'org_id', 'org'),
    check('usage_counters_period_check', sql`${t.period} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
    check(
      'usage_counters_values_check',
      sql`${t.events} >= 0 and ${t.runs} >= 0 and ${t.steps} >= 0 and ${t.tokens} >= 0 and ${t.ledgerBytes} >= 0`,
    ),
  ],
);

export const invoices = pgTable(
  'invoices',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** Finance's invoice number, for example `INV-2026-011`. */
    number: text('number').notNull(),
    periodStart: isoTimestamp('period_start').notNull(),
    periodEnd: isoTimestamp('period_end').notNull(),
    amountPence: bigint('amount_pence', { mode: 'number' }).notNull(),
    currency: text('currency').notNull().default('GBP'),
    status: text('status').$type<'issued' | 'paid' | 'void'>().notNull().default('issued'),
    /** Where finance stored the PDF; not served by the console in v1 (D-159). */
    fileKey: text('file_key'),
    issuedAt: isoTimestamp('issued_at').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'invoices_pkey', columns: [t.orgId, t.number] }),
    idCheck('invoices_org_id_check', 'org_id', 'org'),
    check('invoices_number_check', sql`${t.number} ~ '^[A-Z0-9][A-Z0-9-]{2,39}$'`),
    check('invoices_status_check', sql`${t.status} in ('issued', 'paid', 'void')`),
    check('invoices_currency_check', sql`${t.currency} in ('GBP')`),
    check('invoices_amount_check', sql`${t.amountPence} >= 0`),
    check('invoices_period_check', sql`${t.periodEnd} >= ${t.periodStart}`),
    index('invoices_org_issued_idx').on(t.orgId, t.issuedAt.desc()),
  ],
);
