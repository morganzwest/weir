// Tenant of an agent turn, for the `agent.turn` worker (D-123, as run_tenant() in D-104). A turn
// job carries only turn, agent and event IDs (SPEC §7.3), so the worker learns the tenant through
// the agent_turn_tenant() SECURITY DEFINER function (migration 0014), which returns at most the
// organisation and workspace of the one turn with that exact ID. Everything the worker then does
// goes through withTenant().

import { appDatabase } from './client';
import { isId, type OrgId, type WorkspaceId } from './ids';

/** Where an agent turn lives. */
export interface AgentTurnTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

/** The organisation and workspace of turn `turnId`, or null when there is no such turn. */
export async function agentTurnTenant(turnId: string): Promise<AgentTurnTenant | null> {
  if (!isId('turn', turnId)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from agent_turn_tenant($1)',
    [turnId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { orgId: row.org_id as OrgId, workspaceId: row.workspace_id as WorkspaceId };
}
