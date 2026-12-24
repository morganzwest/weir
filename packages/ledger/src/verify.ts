// verify(): recomputes a workspace chain (FR-92), streamed in batches so memory stays flat for
// any ledger size, and records the result as `ledger.verified`.

import { type TenantCtx, type WorkspaceId, withTenant } from '@weir/db';
import { type LedgerEntry, type LedgerVerification, NotFound } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { sql } from 'drizzle-orm';
import { append } from './append';
import { ENTRY_COLUMNS, type EntryRow, rowTsMicros } from './entry';
import { ChainVerifier } from './verifier';

/** Rows read per round trip (BUILD_PLAN T1.4). */
export const VERIFY_BATCH_SIZE = 5000;

export interface VerifyProgress {
  checked: number;
  /** Entries in the chain when verification started. */
  total: number;
}

export interface VerifyOptions {
  /** Rows per batch. Defaults to {@link VERIFY_BATCH_SIZE}. */
  batchSize?: number;
  /**
   * Write the result as a `ledger.verified` entry by `ctx.actor` (FR-92). Defaults to true; pass
   * false for checks that must not change the chain (tests, previews).
   */
  record?: boolean;
  /** Called after every batch, for progress bars. */
  onProgress?: (progress: VerifyProgress) => void;
  /** Stops between batches; the promise rejects with the signal's reason. */
  signal?: AbortSignal;
}

export interface VerifyResult extends LedgerVerification {
  /** The `ledger.verified` entry, when recorded. */
  recorded: LedgerEntry | null;
}

/**
 * Verifies every entry of `workspaceId` that existed when verification started: seq continuity
 * from 1, prev_hash links from the genesis hash, payload digests (redacted entries use the
 * retained digest) and the §6.5 entry hash. Each batch runs in its own short withTenant()
 * transaction, so a long verification never holds a snapshot or blocks appends; rows are
 * immutable apart from redaction, which keeps every hashed field, so batches stay consistent.
 */
export async function verify(
  ctx: TenantCtx,
  workspaceId: WorkspaceId,
  options: VerifyOptions = {},
): Promise<VerifyResult> {
  const batchSize = options.batchSize ?? VERIFY_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError('batchSize must be a positive integer.');
  }
  if (!ctx.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }

  return span('ledger.verify', { orgId: ctx.orgId, workspaceId }, async (s) => {
    // Gapless seq means the head seq is the entry count; entries appended later are out of scope.
    const total = await withTenant(ctx, async (tx) => {
      const result = await tx.execute<{ head: string }>(
        sql`SELECT coalesce(max(seq), 0)::text AS head FROM ledger_entries WHERE workspace_id = ${workspaceId}`,
      );
      return Number(result.rows[0]?.head ?? 0);
    });

    const verifier = new ChainVerifier();
    let after = 0;
    while (after < total) {
      options.signal?.throwIfAborted();
      const rows = await withTenant(ctx, async (tx) => {
        const result = await tx.execute<EntryRow>(sql`
          SELECT ${ENTRY_COLUMNS}
            FROM ledger_entries e
           WHERE e.workspace_id = ${workspaceId} AND e.seq > ${after} AND e.seq <= ${total}
           ORDER BY e.seq
           LIMIT ${batchSize}`);
        return result.rows;
      });
      const last = rows.at(-1);
      if (!last) break;
      for (const row of rows) {
        verifier.push({
          seq: Number(row.seq),
          tsMicros: rowTsMicros(row),
          type: row.type,
          subjectId: row.subject.id,
          payload: row.payload,
          payloadHash: row.payload_hash,
          prevHash: row.prev_hash,
          hash: row.hash,
          redacted: row.redacted,
        });
      }
      after = Number(last.seq);
      options.onProgress?.({ checked: verifier.checked, total });
    }

    const verification = verifier.result();
    s.setAttributes({
      'weir.ledger.count': verification.count,
      'weir.ledger.failures': verification.failures,
    });

    let recorded: LedgerEntry | null = null;
    if (options.record ?? true) {
      recorded = await withTenant(ctx, (tx) =>
        append(tx, ctx, {
          workspaceId,
          type: 'ledger.verified',
          actor: ctx.actor,
          subject: { kind: 'ledger', id: workspaceId },
          summary: `Integrity check: ${verification.count} entries, ${verification.failures} failures`,
          payload: { ...verification },
        }),
      );
    }
    return { ...verification, recorded };
  });
}
