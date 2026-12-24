// redact(): replaces ledger payloads with a redaction record through ledger_redact(), the only
// path that changes a stored entry (FR-91, FR-95, FR-96, D-34). payload_hash and the chain are
// kept, so verification still passes through the retained digest.

import type { TenantCtx, Tx, WorkspaceId } from '@weir/db';
import { NotFound, ValidationFailed } from '@weir/schemas';
import { sql } from 'drizzle-orm';

export interface RedactInput {
  workspaceId: WorkspaceId;
  /** Entries to redact. Entries already redacted are skipped. */
  seqs: readonly number[];
  /** Shown in the entry sheet ("for {reason}"): `retention`, or the DSAR reason. 1 to 200 characters. */
  reason: string;
}

/**
 * Redacts the payloads of `seqs` in `workspaceId` on behalf of `ctx.actor` and returns how many
 * entries changed. The caller writes any audit entry (`dsar.redaction`) in the same transaction.
 */
export async function redact(tx: Tx, ctx: TenantCtx, input: RedactInput): Promise<number> {
  if (!ctx.workspaceIds.includes(input.workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
  const reason = input.reason.trim();
  if (reason.length === 0 || reason.length > 200) {
    throw new ValidationFailed('The redaction is not valid.', [
      { path: 'reason', message: 'Reason must be 1 to 200 characters' },
    ]);
  }
  if (!input.seqs.every((seq) => Number.isSafeInteger(seq) && seq >= 1)) {
    throw new ValidationFailed('The redaction is not valid.', [
      { path: 'seqs', message: 'Entries must be positive whole numbers' },
    ]);
  }
  if (input.seqs.length === 0) {
    return 0;
  }
  const actor = { kind: ctx.actor.kind, id: ctx.actor.id, label: ctx.actor.label };
  const result = await tx.execute<{ redacted: number }>(sql`
    SELECT ledger_redact(${input.workspaceId}, ${`{${input.seqs.join(',')}}`}::bigint[],
      ${reason}, ${JSON.stringify(actor)}::jsonb) AS redacted`);
  return Number(result.rows[0]?.redacted ?? 0);
}
