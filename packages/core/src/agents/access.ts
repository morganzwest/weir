// Shared by the agent services: who may act and untrusted ID checks (SPEC §2.1, D-120).

import { authorize, type Permission } from '@weir/auth/authz';
import { type AgentId, isId, type TenantCtx, type WorkspaceId } from '@weir/db';
import { AGENT_COPY, NotFound } from '@weir/schemas';

/** Who works on agents: their tenant context and the role read from their membership. */
export interface AgentActor {
  tenant: TenantCtx;
  role: string;
}

/**
 * Throws Forbidden unless the role grants `permission` (when given; every member reads agents),
 * and NotFound for a workspace outside the actor's tenant context.
 */
export function assertAgentAccess(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  permission?: Permission,
): void {
  if (permission) authorize(actor, permission);
  if (!actor.tenant.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
}

/** Untrusted IDs (form or URL values) that are not agent IDs are simply not found. */
export function assertAgentId(agentId: string): asserts agentId is AgentId {
  if (!isId('ag', agentId)) throw new NotFound(AGENT_COPY.notFound);
}
