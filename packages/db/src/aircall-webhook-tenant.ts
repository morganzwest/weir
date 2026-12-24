// The tenant of an Aircall connection named in a webhook URL (D-351). An Aircall webhook call names
// only the connection; weir_app cannot read connections across tenants, so this goes through the
// aircall_webhook_tenant() SECURITY DEFINER function (migration 0071), which returns the IDs of a
// connection that has a webhook, or nothing. The token and settings are then read in withTenant().

import { appDatabase } from './client';
import { type AircallConnectionId, isId, type OrgId, type WorkspaceId } from './ids';

export interface AircallWebhookTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: AircallConnectionId;
}

/** The connection's tenant when it has a webhook, else null (also for malformed IDs). */
export async function aircallWebhookTenant(
  connectionId: string,
): Promise<AircallWebhookTenant | null> {
  if (!isId('acn', connectionId)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from aircall_webhook_tenant($1)',
    [connectionId],
  );
  const row = result.rows[0];
  if (!row || !isId('org', row.org_id) || !isId('ws', row.workspace_id)) return null;
  return {
    orgId: row.org_id as OrgId,
    workspaceId: row.workspace_id as WorkspaceId,
    connectionId: connectionId as AircallConnectionId,
  };
}
