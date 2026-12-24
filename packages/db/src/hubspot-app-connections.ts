// The connections of a HubSpot account that Weir's HubSpot app calls about (D-313). The app's
// webhooks and its "Create Weir event" workflow action name only the HubSpot account (portal);
// weir_app cannot read connections across tenants, so this goes through the
// hubspot_app_connections() SECURITY DEFINER function (migration 0061), which returns the IDs of
// that portal's "Connect with HubSpot" (OAuth) connections, oldest first. Everything else is then
// read in withTenant().

import { appDatabase } from './client';
import { type HubspotConnectionId, isId, type OrgId, type WorkspaceId } from './ids';

export interface HubspotAppConnection {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: HubspotConnectionId;
}

/** Every OAuth connection of the HubSpot account `portalId`; empty for a malformed ID. */
export async function hubspotAppConnections(portalId: string): Promise<HubspotAppConnection[]> {
  if (!/^\d{1,20}$/.test(portalId)) return [];
  const db = await appDatabase();
  const result = await db.$client.query<{
    org_id: string;
    workspace_id: string;
    connection_id: string;
  }>('select org_id, workspace_id, connection_id from hubspot_app_connections($1)', [portalId]);
  return result.rows
    .filter(
      (row) =>
        isId('org', row.org_id) && isId('ws', row.workspace_id) && isId('hsc', row.connection_id),
    )
    .map((row) => ({
      orgId: row.org_id as OrgId,
      workspaceId: row.workspace_id as WorkspaceId,
      connectionId: row.connection_id as HubspotConnectionId,
    }));
}
