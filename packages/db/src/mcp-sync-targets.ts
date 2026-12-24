// The MCP connections the engine's `mcp.sync` cron job re-syncs (D-302). weir_app cannot read
// connections across tenants, so this goes through the mcp_sync_targets() SECURITY DEFINER
// function (migration 0043), which returns IDs of connected connections only; each connection is
// then re-synced in withTenant().

import { appDatabase } from './client';
import { isId, type McpConnectionId, type OrgId, type WorkspaceId } from './ids';

export interface McpSyncTarget {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: McpConnectionId;
}

/** Every connected MCP connection, ordered by organisation, workspace and connection ID. */
export async function mcpSyncTargets(): Promise<McpSyncTarget[]> {
  const db = await appDatabase();
  const result = await db.$client.query<{
    org_id: string;
    workspace_id: string;
    connection_id: string;
  }>('select org_id, workspace_id, connection_id from mcp_sync_targets()');
  return result.rows
    .filter(
      (row) =>
        isId('org', row.org_id) && isId('ws', row.workspace_id) && isId('mcp', row.connection_id),
    )
    .map((row) => ({
      orgId: row.org_id as OrgId,
      workspaceId: row.workspace_id as WorkspaceId,
      connectionId: row.connection_id as McpConnectionId,
    }));
}
