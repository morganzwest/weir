// inspectEntry(): one stored entry and its per-entry verification, for the entry sheet (FR-93,
// D-76). Uses the same checks as verify(): the link to the previous stored hash (genesis for entry
// 1), millisecond ts from the exact stored instant, the payload digest (retained digest when
// redacted) and the §6.5 entry hash.

import type { Tx, WorkspaceId } from '@weir/db';
import type { LedgerBreakReason, LedgerEntry } from '@weir/schemas';
import { sql } from 'drizzle-orm';
import { ENTRY_COLUMNS, type EntryRow, rowTsMicros, toEntry } from './entry';
import { GENESIS_HASH } from './hash';
import { checkEntry } from './verifier';

export interface InspectedEntry {
  entry: LedgerEntry;
  /** True when every check passes. */
  ok: boolean;
  /** Failed checks in a stable order; empty when `ok`. */
  reasons: LedgerBreakReason[];
}

/**
 * Reads entry `seq` of `workspaceId` and verifies it against the entry before it. Returns null when
 * the entry does not exist or RLS hides it. `tx` must be a withTenant() transaction.
 */
export async function inspectEntry(
  tx: Tx,
  workspaceId: WorkspaceId,
  seq: number,
): Promise<InspectedEntry | null> {
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  const result = await tx.execute<EntryRow>(sql`
    SELECT ${ENTRY_COLUMNS}
      FROM ledger_entries e
     WHERE e.workspace_id = ${workspaceId} AND e.seq BETWEEN ${seq - 1} AND ${seq}
     ORDER BY e.seq`);
  const row = result.rows.find((r) => Number(r.seq) === seq);
  if (!row) return null;
  const previous = result.rows.find((r) => Number(r.seq) === seq - 1);

  const reasons = checkEntry(
    {
      seq,
      tsMicros: rowTsMicros(row),
      type: row.type,
      subjectId: row.subject.id,
      payload: row.payload,
      payloadHash: row.payload_hash,
      prevHash: row.prev_hash,
      hash: row.hash,
      redacted: row.redacted,
    },
    seq === 1
      ? { prevHash: GENESIS_HASH }
      : previous
        ? { prevHash: previous.hash }
        : // The entry before it is missing: nothing to link to.
          {},
  );
  if (seq > 1 && !previous) reasons.unshift('seq_gap');
  return { entry: toEntry(row), ok: reasons.length === 0, reasons };
}
