// Data subject key index (T6.2, SPEC FR-95, D-33 as amended by D-148). One row per personal-data
// key value of an event's data or an approval's context, as a keyed digest, so a data subject
// request finds the rows through a b-tree probe instead of scanning payloads.
//
// Why not GIN containment on the payloads: under forced row level security Postgres only uses a
// user condition as an index condition when its operator is leakproof, and jsonb `@>` is not, so
// a GIN index on `data` is never used by weir_app. Text equality is leakproof.
//
// Rows are written by triggers on `events` and `approvals` (migrations/0025_*.sql) and deleted by
// dsar_scrub() when the subject is redacted. The digest is sha256 of `{org_id}:{normalised value}`
// (lower-cased and trimmed; for phone numbers also the digits alone), so the table holds no
// readable personal data and digests differ between organisations. RLS, grants and the triggers
// are hand-written in the migration.

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import type { CorrelationId, OrgId, WorkspaceId } from '../ids';
import { isoTimestamp } from './columns';
import { organisations, workspaces } from './core';

export const SUBJECT_KEY_SOURCE_VALUES = ['event', 'approval'] as const;

export const subjectKeys = pgTable(
  'subject_keys',
  {
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** sha256 hex of `{org_id}:{normalised value}`. */
    keyDigest: text('key_digest').notNull(),
    sourceKind: text('source_kind').$type<(typeof SUBJECT_KEY_SOURCE_VALUES)[number]>().notNull(),
    /** The event or approval ID. */
    sourceId: text('source_id').notNull(),
    correlationId: text('correlation_id').$type<CorrelationId>().notNull(),
    createdAt: isoTimestamp('created_at').notNull().default(sql`now()`),
  },
  (t) => [
    primaryKey({
      name: 'subject_keys_pkey',
      columns: [t.workspaceId, t.keyDigest, t.sourceKind, t.sourceId],
    }),
    foreignKey({
      name: 'subject_keys_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    check('subject_keys_digest_check', sql`${t.keyDigest} ~ '^[0-9a-f]{64}$'`),
    check('subject_keys_source_kind_check', sql`${t.sourceKind} in ('event', 'approval')`),
    index('subject_keys_org_id_idx').on(t.orgId),
    index('subject_keys_source_idx').on(t.workspaceId, t.sourceKind, t.sourceId),
  ],
);
