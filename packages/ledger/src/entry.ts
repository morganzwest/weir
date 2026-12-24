// How ledger rows are read: one column list for append() and verify(), formatted in SQL so the
// values reaching the application do not depend on driver type parsers.

import type { LedgerEntry } from '@weir/schemas';
import { sql } from 'drizzle-orm';

/**
 * Columns of `ledger_entries` (aliased `e`) as the application reads them. `ts` is ISO 8601 UTC
 * with milliseconds; `ts_us` is the exact stored instant in epoch microseconds, so verification
 * can see sub-millisecond tampering that the hashed epoch-ms value would hide.
 */
export const ENTRY_COLUMNS = sql.raw(`e.org_id, e.workspace_id, e.seq::text AS seq,
  to_char(e.ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
  (extract(epoch FROM e.ts) * 1000000)::bigint::text AS ts_us,
  e.type, e.actor, e.subject, e.correlation_id, e.summary, e.payload, e.payload_hash,
  e.prev_hash, e.hash, e.redacted`);

/** A row selected with {@link ENTRY_COLUMNS}. */
export interface EntryRow {
  [column: string]: unknown;
  org_id: string;
  workspace_id: string;
  seq: string;
  ts: string;
  ts_us: string;
  type: string;
  actor: LedgerEntry['actor'];
  subject: LedgerEntry['subject'];
  correlation_id: string | null;
  summary: string;
  payload: Record<string, unknown>;
  payload_hash: string;
  prev_hash: string;
  hash: string;
  redacted: boolean;
}

function toSafeInteger(text: string, column: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`Ledger column ${column} is out of range.`);
  }
  return value;
}

/** Maps a row to the FR-90 entry shape. */
export function toEntry(row: EntryRow): LedgerEntry {
  return {
    orgId: row.org_id,
    workspaceId: row.workspace_id,
    seq: toSafeInteger(row.seq, 'seq'),
    ts: row.ts,
    type: row.type,
    actor: row.actor,
    subject: row.subject,
    correlationId: row.correlation_id,
    summary: row.summary,
    payload: row.payload,
    payloadHash: row.payload_hash,
    prevHash: row.prev_hash,
    hash: row.hash,
    redacted: row.redacted,
  };
}

/** The stored instant in epoch microseconds. */
export function rowTsMicros(row: EntryRow): number {
  return toSafeInteger(row.ts_us, 'ts');
}
