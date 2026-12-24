// Shared by the knowledge services: who may act and the workspace check (SPEC §2.1, D-121).

import type { TenantCtx, WorkspaceId } from '@weir/db';
import { NotFound } from '@weir/schemas';

/** Who works on knowledge: their tenant context and the role read from their membership. */
export interface KnowledgeActor {
  tenant: TenantCtx;
  role: string;
}

/** NotFound for a workspace outside the actor's tenant context. */
export function assertKnowledgeWorkspace(actor: KnowledgeActor, workspaceId: WorkspaceId): void {
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}
