// The tenant of a HubSpot connection named in a webhook URL (D-238). A HubSpot webhook call names
// only the connection; weir_app cannot read connections across tenants, so this goes through the
// hubspot_webhook_tenant() SECURITY DEFINER function (migration 0055), which returns the IDs of a
// connection whose webhooks are on, or nothing. The secret and settings are then read in
// withTenant().

import { appDatabase } from './client';
import { type HubspotConnectionId, isId, type OrgId, type WorkspaceId } from './ids';

export interface HubspotWebhookTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: HubspotConnectionId;
}

/** The connection's tenant when its webhooks are on, else null (also for malformed IDs). */
export async function hubspotWebhookTenant(
  connectionId: string,
): Promise<HubspotWebhookTenant | null> {
  if (!isId('hsc', connectionId)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from hubspot_webhook_tenant($1)',
    [connectionId],
  );
  const row = result.rows[0];
  if (!row || !isId('org', row.org_id) || !isId('ws', row.workspace_id)) return null;
  return {
    orgId: row.org_id as OrgId,
    workspaceId: row.workspace_id as WorkspaceId,
    connectionId: connectionId as HubspotConnectionId,
  };
}
