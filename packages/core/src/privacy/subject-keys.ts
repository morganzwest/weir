// Subject key re-index (D-148 as amended by D-156). The insert triggers of 0025 index an event's
// data and an approval's context under the workspace's PII fields as they were at insert, so a
// field added on Guardrails later would leave older rows out of a data subject search. Saving new
// PII fields sends one `subject_keys.reindex` job per workspace; the job walks the workspace's
// events and approvals in batches, each in its own withTenant() transaction, and adds the digests
// of the current fields. Rows are only added (a removed field's keys stay, which can only widen a
// search, never hide data); values the retention sweep or DSAR already replaced are skipped.
// Nothing here logs row contents.

import type { OrgId, TenantCtx, Tx, WorkspaceId } from '@weir/db';
import { withTenant } from '@weir/db';
import { span } from '@weir/telemetry';
import { sql } from 'drizzle-orm';

/** Rows read per transaction. */
export const REINDEX_BATCH = 1_000;

const REINDEX_ACTOR = Object.freeze({
  kind: 'system',
  id: 'subject_keys.reindex',
  label: 'Subject key re-index',
});

/** The PII fields the 0025 trigger falls back to when the workspace has no policy row. */
const DEFAULT_PII_FIELDS = ['name', 'guestName', 'email', 'phone'];

export interface ReindexTarget {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

export interface ReindexResult {
  events: number;
  approvals: number;
}

interface Cursor {
  at: string;
  id: string;
}

async function piiFields(tx: Tx, workspaceId: WorkspaceId): Promise<string[]> {
  const result = await tx.execute<{ fields: string[] | null }>(
    sql`SELECT pii_fields AS fields FROM policies WHERE workspace_id = ${workspaceId} LIMIT 1`,
  );
  return [...(result.rows[0]?.fields ?? DEFAULT_PII_FIELDS), 'reservationId'];
}

/** Indexes one batch of `kind` after `cursor`; returns the batch size and the next cursor. */
async function batch(
  tx: Tx,
  target: ReindexTarget,
  kind: 'event' | 'approval',
  fields: string[],
  cursor: Cursor | null,
  limit: number,
): Promise<{ rows: number; next: Cursor | null }> {
  const table = kind === 'event' ? sql.raw('events') : sql.raw('approvals');
  const at = kind === 'event' ? sql.raw('ts') : sql.raw('created_at');
  const doc = kind === 'event' ? sql.raw('data') : sql.raw('context');
  const after = cursor
    ? sql`AND (s.${at}, s.id) > (${cursor.at}::timestamptz, ${cursor.id})`
    : sql``;
  const fieldList = sql`ARRAY[${sql.join(
    fields.map((f) => sql`${f}`),
    sql`, `,
  )}]::text[]`;
  const result = await tx.execute<{ rows: number; last_at: string | null; last_id: string | null }>(
    sql`WITH batch AS (
          SELECT s.id, s.org_id, s.workspace_id, s.correlation_id, s.${doc} AS doc,
                 s.${at} AS at
            FROM ${table} s
           WHERE s.workspace_id = ${target.workspaceId} ${after}
           ORDER BY s.${at}, s.id
           LIMIT ${limit}
        ), indexed AS (
          INSERT INTO subject_keys (org_id, workspace_id, key_digest, source_kind, source_id,
                                    correlation_id)
          SELECT DISTINCT b.org_id, b.workspace_id, d.digest, ${kind}::text, b.id, b.correlation_id
            FROM batch b
           CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(b.doc) = 'object'
                                              THEN b.doc ELSE '{}'::jsonb END) AS e(key, value)
           CROSS JOIN LATERAL unnest(subject_key_digests(b.org_id, e.value #>> '{}')) AS d(digest)
           WHERE e.key = ANY (${fieldList})
             AND jsonb_typeof(e.value) IN ('string', 'number')
             AND (e.value #>> '{}') <> '[redacted]'
          ON CONFLICT DO NOTHING
        ), last AS (
          SELECT at, id FROM batch ORDER BY at DESC, id DESC LIMIT 1
        )
        SELECT (SELECT count(*)::int FROM batch) AS rows,
               (SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') FROM last)
                 AS last_at,
               (SELECT id FROM last) AS last_id`,
  );
  const row = result.rows[0];
  const rows = Number(row?.rows ?? 0);
  const next = row?.last_at && row.last_id ? { at: row.last_at, id: row.last_id } : null;
  return { rows, next };
}

/**
 * Adds the subject keys of the workspace's current PII fields to every event and approval
 * (the `subject_keys.reindex` job, D-156). Idempotent: existing keys are left alone.
 */
export async function reindexSubjectKeys(
  target: ReindexTarget,
  options: { batchSize?: number } = {},
): Promise<ReindexResult> {
  const limit = options.batchSize ?? REINDEX_BATCH;
  const tenant: TenantCtx = {
    orgId: target.orgId,
    workspaceIds: [target.workspaceId],
    actor: REINDEX_ACTOR,
  };
  return span(
    'privacy.reindex_subject_keys',
    { orgId: target.orgId, workspaceId: target.workspaceId },
    async () => {
      const fields = await withTenant(tenant, (tx) => piiFields(tx, target.workspaceId));
      const out: ReindexResult = { events: 0, approvals: 0 };
      for (const kind of ['event', 'approval'] as const) {
        let cursor: Cursor | null = null;
        for (;;) {
          const step = await withTenant(tenant, (tx) =>
            batch(tx, target, kind, fields, cursor, limit),
          );
          out[kind === 'event' ? 'events' : 'approvals'] += step.rows;
          if (step.rows < limit || !step.next) break;
          cursor = step.next;
        }
      }
      return out;
    },
  );
}
