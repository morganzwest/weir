// Ledger entries (SPEC FR-90, FR-91, §6.5, §10). Append-only, hash-chained per workspace.
//
// The application never inserts or updates this table directly: rows are written only by the
// SECURITY DEFINER function ledger_append() and payloads replaced only by ledger_redact(). Both
// functions, RLS, grants and the guard trigger are hand-written in the migration
// (migrations/0001_*.sql). weir_app holds SELECT only. Use @weir/ledger, never this table,
// to write.

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { type CorrelationId, type OrgId, typeIdPattern, type WorkspaceId } from '../ids';
import { organisations, workspaces } from './core';

/** FR-90 `actor`. */
export interface LedgerActorJson {
  kind: string;
  id: string;
  label: string;
}

/** FR-90 `subject`. */
export interface LedgerSubjectJson {
  kind: string;
  id: string;
}

const HEX_DIGEST = '^[0-9a-f]{64}$';

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id')
      .$type<WorkspaceId>()
      .notNull()
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    /** Gapless per workspace, from 1 (FR-90). */
    seq: bigint('seq', { mode: 'number' }).notNull(),
    /** Millisecond precision, so the epoch-ms value in the hash covers it exactly (D-75). */
    ts: timestamp('ts', { withTimezone: true, mode: 'string' }).notNull(),
    type: text('type').notNull(),
    actor: jsonb('actor').$type<LedgerActorJson>().notNull(),
    subject: jsonb('subject').$type<LedgerSubjectJson>().notNull(),
    correlationId: text('correlation_id').$type<CorrelationId>(),
    summary: text('summary').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    payloadHash: text('payload_hash').notNull(),
    prevHash: text('prev_hash').notNull(),
    hash: text('hash').notNull(),
    redacted: boolean('redacted').notNull().default(false),
  },
  (t) => [
    primaryKey({ name: 'ledger_entries_pkey', columns: [t.workspaceId, t.seq] }),
    check('ledger_entries_org_id_check', sql.raw(`"org_id" ~ '${typeIdPattern('org')}'`)),
    check(
      'ledger_entries_workspace_id_check',
      sql.raw(`"workspace_id" ~ '${typeIdPattern('ws')}'`),
    ),
    check(
      'ledger_entries_correlation_id_check',
      sql.raw(`"correlation_id" ~ '${typeIdPattern('cor')}'`),
    ),
    check('ledger_entries_seq_check', sql`${t.seq} >= 1`),
    check('ledger_entries_ts_check', sql`${t.ts} = date_trunc('milliseconds', ${t.ts})`),
    check('ledger_entries_type_check', sql.raw(`"type" ~ '^[a-z][a-z_]*(\\.[a-z][a-z_]*)+$'`)),
    check(
      'ledger_entries_actor_check',
      sql`jsonb_typeof(${t.actor}) = 'object' and ${t.actor} ?& array['kind', 'id', 'label']`,
    ),
    check(
      'ledger_entries_subject_check',
      sql`jsonb_typeof(${t.subject}->'id') = 'string' and jsonb_typeof(${t.subject}->'kind') = 'string' and strpos(${t.subject}->>'id', '|') = 0`,
    ),
    check('ledger_entries_summary_check', sql`length(${t.summary}) between 1 and 1000`),
    check('ledger_entries_payload_check', sql`jsonb_typeof(${t.payload}) = 'object'`),
    check('ledger_entries_payload_hash_check', sql.raw(`"payload_hash" ~ '${HEX_DIGEST}'`)),
    check('ledger_entries_prev_hash_check', sql.raw(`"prev_hash" ~ '${HEX_DIGEST}'`)),
    check('ledger_entries_hash_check', sql.raw(`"hash" ~ '${HEX_DIGEST}'`)),
    index('ledger_entries_org_id_idx').on(t.orgId),
    index('ledger_entries_correlation_idx')
      .on(t.workspaceId, t.correlationId)
      .where(sql`${t.correlationId} is not null`),
    index('ledger_entries_type_idx').on(t.workspaceId, t.type, t.seq),
  ],
);
