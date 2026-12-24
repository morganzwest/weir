// Shared by the contract services: who may act and untrusted ID checks (SPEC §2.1, D-115).

import { authorize, type Permission } from '@weir/auth/authz';
import { type ContractId, isId, type TenantCtx, type WorkspaceId } from '@weir/db';
import { CONTRACT_COPY, NotFound } from '@weir/schemas';

/** Who works on contracts: their tenant context and the role read from their membership. */
export interface ContractActor {
  tenant: TenantCtx;
  role: string;
}

/**
 * Throws Forbidden unless the role grants `permission` (when given; every member reads
 * contracts), and NotFound for a workspace outside the actor's tenant context.
 */
export function assertContractAccess(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  permission?: Permission,
): void {
  if (permission) authorize(actor, permission);
  if (!actor.tenant.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
}

/** Untrusted IDs (form or URL values) that are not contract IDs are simply not found. */
export function assertContractId(contractId: string): asserts contractId is ContractId {
  if (!isId('ctr', contractId)) throw new NotFound(CONTRACT_COPY.notFound);
}
