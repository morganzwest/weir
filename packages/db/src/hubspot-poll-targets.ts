// The HubSpot connections the engine's `hubspot.poll` cron job visits (D-218). weir_app cannot read
// connections across tenants, so this goes through the hubspot_poll_targets() SECURITY DEFINER
// function (migration 0040), which returns IDs of active connections only; each connection is then
// polled in withTenant().

import { appDatabase } from './client';
import { type HubspotConnectionId, isId, type OrgId, type WorkspaceId } from './ids';

export interface HubspotPollTarget {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: HubspotConnectionId;
}

/** Every active HubSpot connection, ordered by organisation, workspace and connection ID. */
export async function hubspotPollTargets(): Promise<HubspotPollTarget[]> {
  const db = await appDatabase();
  const result = await db.$client.query<{
    org_id: string;
    workspace_id: string;
    connection_id: string;
  }>('select org_id, workspace_id, connection_id from hubspot_poll_targets()');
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
