// Retention sweep progress (T6.3, SPEC FR-96, D-34 as amended by D-151). One row per workspace:
// how far the nightly `retention.sweep` has scrubbed payloads and transcripts, and the highest
// ledger `seq` whose payload it has looked at. Everything before a watermark was scrubbed once, so
// each night only touches the day that has just passed the retention period. Legal hold leaves
// the watermarks where they are; the sweep after the hold is lifted catches up from them.
// RLS and grants are hand-written in the migration.

import { sql } from 'drizzle-orm';
import { bigint, foreignKey, index, pgTable, text } from 'drizzle-orm/pg-core';
import type { OrgId, WorkspaceId } from '../ids';
import { isoTimestamp } from './columns';
import { organisations, workspaces } from './core';

export const retentionState = pgTable(
  'retention_state',
  {
    workspaceId: text('workspace_id').$type<WorkspaceId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    /** Events, steps and approvals created before this were scrubbed (payload days). */
    payloadThrough: isoTimestamp('payload_through'),
    /** Turns, messages and chat events created before this were scrubbed (transcript days). */
    transcriptThrough: isoTimestamp('transcript_through'),
    /**
     * Error text of runs that ended before this, and of their steps, was cleared (payload days).
     * Apart from `payloadThrough`, which had passed older runs before errors were swept.
     */
    errorThrough: isoTimestamp('error_through'),
    /** Ledger entries up to this seq were redacted or are newer than the cutoff was. */
    ledgerSeq: bigint('ledger_seq', { mode: 'number' }).notNull().default(0),
    lastSweptAt: isoTimestamp('last_swept_at'),
    createdAt: isoTimestamp('created_at').notNull().default(sql`now()`),
    updatedAt: isoTimestamp('updated_at').notNull().default(sql`now()`),
  },
  (t) => [
    foreignKey({
      name: 'retention_state_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('retention_state_org_id_idx').on(t.orgId),
  ],
);
