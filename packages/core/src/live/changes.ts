// What the live stream sends (SPEC FR-26, NFR-03, BUILD_PLAN §3.5, D-90): the workspace's ledger
// entries after a cursor, as IDs only. Every state change writes the ledger (SPEC §7.2 #8), and
// `seq` is gapless and assigned in commit order under the ledger lock (D-75), so the ledger is a
// complete, ordered change feed per workspace that a reconnecting client can resume from.

import { type OrgId, schema, type TenantCtx, type WorkspaceId, withTenant } from '@weir/db';
import type { LiveMessage } from '@weir/schemas';
import { and, asc, eq, gt, max } from 'drizzle-orm';

const { ledgerEntries } = schema;

/**
 * The tenant the live hub reads one workspace's ledger in: that organisation and workspace only.
 * Nothing it reads leaves as content. withTenant() re-validates both IDs.
 */
export function liveTenant(orgId: string, workspaceId: string): TenantCtx {
  return {
    orgId: orgId as OrgId,
    workspaceIds: [workspaceId as WorkspaceId],
    actor: { kind: 'system', id: 'live', label: 'Live updates' },
  };
}

/** The workspace's latest ledger sequence number, 0 when the ledger is empty. */
export async function liveHead(orgId: string, workspaceId: string): Promise<number> {
  const tenant = liveTenant(orgId, workspaceId);
  const [row] = await withTenant(tenant, (tx) =>
    tx
      .select({ head: max(ledgerEntries.seq) })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, workspaceId as WorkspaceId)),
  );
  return Number(row?.head ?? 0);
}

/** Up to `limit` ledger entries of the workspace after `afterSeq`, oldest first, as IDs only. */
export async function liveChangesAfter(
  orgId: string,
  workspaceId: string,
  afterSeq: number,
  limit: number,
): Promise<LiveMessage[]> {
  const tenant = liveTenant(orgId, workspaceId);
  const rows = await withTenant(tenant, (tx) =>
    tx
      .select({
        seq: ledgerEntries.seq,
        type: ledgerEntries.type,
        subject: ledgerEntries.subject,
        correlationId: ledgerEntries.correlationId,
        ts: ledgerEntries.ts,
      })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.workspaceId, workspaceId as WorkspaceId),
          gt(ledgerEntries.seq, afterSeq),
        ),
      )
      .orderBy(asc(ledgerEntries.seq))
      .limit(limit),
  );
  return rows.map((row) => ({
    seq: row.seq,
    type: row.type,
    subject: { kind: row.subject.kind, id: row.subject.id },
    correlationId: row.correlationId ?? null,
    ts: new Date(row.ts).toISOString(),
  }));
}
