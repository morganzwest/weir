// Console E2E fixture (T2.9, apps/console/e2e/trace.spec.ts): a two-flow emit chain made through the
// real gateway, router, advancer and emit handler. "Order intake" runs on `order.placed` and emits
// `order.confirmed`; "Order confirmation" runs on that and emits `order.notified`. Both runs
// complete, so the causation trace shows event > run > event > run > event.
//
// `node --import tsx src/test/e2e-emit-chain.ts <orgId> <workspaceId> <userId>`; prints the
// trigger event ID, then the first run's ID. Needs DATABASE_URL.
// Test-only: never part of the engine build.

import { closeDatabase, type OrgId, type RunId, type UserId, type WorkspaceId } from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { DEFAULT_FLOW_SETTINGS, type FlowDefinition, flowDefinitionSchema } from '@weir/schemas';
import { createFakeClock } from '@weir/testing';
import { createHandlerRegistry } from '../handlers';
import { drain, FakeQueue, publishFlow, runOf, type Tenant } from './harness';

const [orgId, ws, userId] = process.argv.slice(2) as [OrgId, WorkspaceId, UserId];
if (!orgId || !ws || !userId) {
  process.stderr.write('usage: e2e-emit-chain.ts <orgId> <workspaceId> <userId>\n');
  process.exit(1);
}

const tenant: Tenant = {
  orgId,
  userId,
  ws,
  ctx: { orgId, workspaceIds: [ws], userId, actor: { kind: 'human', id: userId, label: 'E2E' } },
};

/** trigger `on` -> emit `emits`. */
function emitFlow(on: string, emits: string): FlowDefinition {
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger: { kind: 'event', name: on },
    settings: DEFAULT_FLOW_SETTINGS,
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'Trigger',
        x: 400,
        y: 40,
        cfg: { kind: 'event', name: on },
      },
      {
        id: 'n2',
        type: 'emit',
        name: `Emit ${emits}`,
        x: 400,
        y: 180,
        cfg: { event: emits, data: { orderId: '{{ event.data.orderId }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  });
}

const clock = createFakeClock(Date.now() - 10_000);
const queue = new FakeQueue(clock);

try {
  await publishFlow(tenant, emitFlow('order.placed', 'order.confirmed'), { name: 'Order intake' });
  await publishFlow(tenant, emitFlow('order.confirmed', 'order.notified'), {
    name: 'Order confirmation',
  });
  const placed = await publish(
    tenant.ctx,
    {
      workspaceId: ws,
      name: 'order.placed',
      data: { orderId: 'ORD-1001' },
      source: { kind: 'human', id: userId, label: 'E2E' },
      principal: { kind: 'session', userId },
    },
    { clock, router: createFlowRouter({ queue }) },
  );
  if (!placed.accepted) throw new Error(`Event blocked: ${placed.event.reason}`);
  const deps = { clock, random: () => 0.5, handlers: createHandlerRegistry(), queue };
  await drain(queue, clock, deps, { untilIdle: true });
  const [intake] = placed.routed.runIds as RunId[];
  if (!intake) throw new Error('order.placed started no run.');
  const first = await runOf(tenant, intake);
  if (first.status !== 'completed')
    throw new Error(`Expected a completed run, got ${first.status}.`);
  process.stdout.write(`${placed.event.id}\n${intake}\n`);
} finally {
  await closeDatabase();
}
