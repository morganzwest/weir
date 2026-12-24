// How step handlers publish events (T2.7, SPEC FR-20, §7.2 step 7, D-19): through
// `gateway.publish()` only (CLAUDE.md golden rule 2), into the run's own workspace, with the
// engine's injected clock. Called outside any transaction (D-77: publish opens its own).

import type { TenantCtx, WorkspaceId } from '@weir/db';
import { createFlowRouter, type GatewayDeps, publish } from '@weir/gateway';
import type { EngineDeps, RunPublisher } from './types';

/** The gateway collaborators an emit step publishes with. */
function gatewayDepsOf(deps: EngineDeps): GatewayDeps {
  const extra = deps.gateway ?? {};
  return {
    ...extra,
    clock: deps.clock,
    router: extra.router ?? createFlowRouter(deps.queue ? { queue: deps.queue } : {}),
  };
}

/** A publisher bound to the run's tenant and workspace. */
export function runPublisher(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  deps: EngineDeps,
): RunPublisher {
  const gateway = gatewayDepsOf(deps);
  return (input) => publish(tenant, { ...input, workspaceId }, gateway);
}
