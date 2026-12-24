// Requests that operations and sales fulfil by hand (T7.9, D-159, D-168): "Request export" on
// Data and privacy (`org.export_requested`) and "Change plan" on Billing (`org.updated` with
// `planChangeRequested`). The services write the ledger entry and a structured log line with no
// personal data; this list, read per organisation through withTenant() as a system actor, is what
// the ops script `pnpm --filter @weir/core ops:requests` prints for the daily check.

import {
  isId,
  type OrgId,
  retentionWorkspaces,
  schema,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { and, asc, eq, gte, inArray, or, sql } from 'drizzle-orm';

const { ledgerEntries, organisations } = schema;

export interface OpsRequest {
  orgId: OrgId;
  orgName: string;
  orgSlug: string;
  kind: 'org_export' | 'plan_change';
  /** The plan asked for (plan changes only). */
  plan: string | null;
  requestedAt: string;
  /** The ledger entry: `{workspaceId}#{seq}`. */
  entry: string;
}

const opsActor = { kind: 'system', id: 'ops.requests', label: 'Operations' } as const;

/** Export and plan change requests made since `since`, oldest first, across organisations. */
export async function listOpsRequests(since: Date): Promise<OpsRequest[]> {
  const byOrg = new Map<OrgId, WorkspaceId[]>();
  for (const row of await retentionWorkspaces()) {
    byOrg.set(row.orgId, [...(byOrg.get(row.orgId) ?? []), row.workspaceId]);
  }
  const found: OpsRequest[] = [];
  for (const [orgId, workspaceIds] of byOrg) {
    if (!isId('org', orgId)) continue;
    const rows = await withTenant({ orgId, workspaceIds, actor: opsActor }, async (tx) => {
      const [org] = await tx
        .select({ name: organisations.name, slug: organisations.slug })
        .from(organisations)
        .where(eq(organisations.id, orgId));
      const entries = await tx
        .select({
          workspaceId: ledgerEntries.workspaceId,
          seq: ledgerEntries.seq,
          type: ledgerEntries.type,
          ts: ledgerEntries.ts,
          payload: ledgerEntries.payload,
        })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.orgId, orgId),
            inArray(ledgerEntries.workspaceId, workspaceIds),
            gte(ledgerEntries.ts, since.toISOString()),
            or(
              eq(ledgerEntries.type, 'org.export_requested'),
              and(
                eq(ledgerEntries.type, 'org.updated'),
                sql`${ledgerEntries.payload} ? 'planChangeRequested'`,
              ),
            ),
          ),
        )
        .orderBy(asc(ledgerEntries.ts));
      return { org, entries };
    });
    for (const entry of rows.entries) {
      const plan = (entry.payload as { planChangeRequested?: unknown } | null)?.planChangeRequested;
      found.push({
        orgId,
        orgName: rows.org?.name ?? '',
        orgSlug: rows.org?.slug ?? '',
        kind: entry.type === 'org.export_requested' ? 'org_export' : 'plan_change',
        plan: typeof plan === 'string' ? plan : null,
        requestedAt: new Date(entry.ts).toISOString(),
        entry: `${entry.workspaceId}#${entry.seq}`,
      });
    }
  }
  return found.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
}
