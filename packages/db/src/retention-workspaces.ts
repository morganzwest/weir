// The workspaces the nightly `retention.sweep` visits (T6.3, SPEC FR-96, §7.3). weir_app cannot
// read workspaces across tenants, so this goes through the retention_workspaces() SECURITY DEFINER
// function (migration 0026), which returns IDs only; each workspace is then swept in withTenant().

import { appDatabase } from './client';
import { isId, type OrgId, type WorkspaceId } from './ids';

export interface RetentionWorkspace {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

/** Every workspace, ordered by organisation and workspace ID. */
export async function retentionWorkspaces(): Promise<RetentionWorkspace[]> {
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from retention_workspaces()',
  );
  return result.rows
    .filter((row) => isId('org', row.org_id) && isId('ws', row.workspace_id))
    .map((row) => ({ orgId: row.org_id as OrgId, workspaceId: row.workspace_id as WorkspaceId }));
}
