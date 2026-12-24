// Shared by the flow services: who may act, untrusted ID checks and the JSON hash (D-101).

import { authorize, type Permission } from '@weir/auth/authz';
import { type FlowId, isId, type TenantCtx, type WorkspaceId } from '@weir/db';
import { canonicalize, sha256Hex } from '@weir/ledger';
import { FLOW_STORAGE_COPY, NotFound, ValidationFailed } from '@weir/schemas';

/** Who works on flows: their tenant context and the role read from their membership. */
export interface FlowActor {
  tenant: TenantCtx;
  role: string;
}

/**
 * Throws Forbidden unless the role grants `permission` (when given; every member reads flows),
 * and NotFound for a workspace outside the actor's tenant context.
 */
export function assertFlowAccess(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  permission?: Permission,
): void {
  if (permission) authorize(actor, permission);
  if (!actor.tenant.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
}

/** Untrusted IDs (form or URL values) that are not flow IDs are simply not found. */
export function assertFlowId(flowId: string): asserts flowId is FlowId {
  if (!isId('flw', flowId)) throw new NotFound(FLOW_STORAGE_COPY.notFound);
}

/** sha256_hex(JCS(value)): `definition_hash` and `draft_hash` (D-101, Appendix A build#13). */
export function flowJsonHash(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

/** A zod schema, seen through `safeParse` only (core does not depend on zod directly). */
interface Parser<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | {
        success: false;
        error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] };
      };
}

/** Parses service input, turning zod issues into ValidationFailed field issues. */
export function parseInput<T>(schema: Parser<T>, input: unknown, detail: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationFailed(
      detail,
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  return parsed.data;
}
