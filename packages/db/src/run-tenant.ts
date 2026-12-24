// Tenant of a run, for engine workers (D-104). The one tenant read the engine does before the
// tenant is known: an engine job carries only `{ runId }` (SPEC §7.3).
//
// It goes through the run_tenant() SECURITY DEFINER function (migration 0007), which returns at
// most the organisation and workspace of the one run with that exact ID; weir_app cannot read
// runs across tenants. Everything the worker then does goes through withTenant().

import { appDatabase } from './client';
import { isId, type OrgId, type WorkspaceId } from './ids';

/** Where a run lives. */
export interface RunTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

/** The organisation and workspace of run `runId`, or null when there is no such run. */
export async function runTenant(runId: string): Promise<RunTenant | null> {
  if (!isId('run', runId)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from run_tenant($1)',
    [runId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { orgId: row.org_id as OrgId, workspaceId: row.workspace_id as WorkspaceId };
}
