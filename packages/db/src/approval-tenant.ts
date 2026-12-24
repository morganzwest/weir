// Tenant of an approval, for the engine's `approval.sla` worker (SPEC §7.3, D-132). The job carries
// only `{ approvalId }`, so the worker must learn the approval's tenant before it can open
// withTenant(). It goes through the approval_tenant() SECURITY DEFINER function (migration 0018),
// which returns at most the organisation and workspace of the one approval with that exact ID;
// weir_app cannot read approvals across tenants.

import { appDatabase } from './client';
import { isId, type OrgId, type WorkspaceId } from './ids';

/** Where an approval lives. */
export interface ApprovalTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

/** The organisation and workspace of approval `approvalId`, or null when there is none. */
export async function approvalTenant(approvalId: string): Promise<ApprovalTenant | null> {
  if (!isId('apr', approvalId)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from approval_tenant($1)',
    [approvalId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { orgId: row.org_id as OrgId, workspaceId: row.workspace_id as WorkspaceId };
}
