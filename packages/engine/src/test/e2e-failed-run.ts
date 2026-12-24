// Console E2E fixture (T2.8, apps/console/e2e/runs.spec.ts): a published flow and one run of it that
// failed at its second step, made through the real gateway, router and advancer with scripted
// handlers. The first step (code) completes; the second (condition) fails without retries. The
// console's "Retry from failed step" then hands the run to a real engine, which memoises the code
// step and runs the condition for real, so the run completes with no sandbox involved.
//
// `node --import tsx src/test/e2e-failed-run.ts <orgId> <workspaceId> <userId>`; prints the run
// ID. Needs DATABASE_URL. Test-only: never part of the engine build.

import type { OrgId, UserId, WorkspaceId } from '@weir/db';
import { closeDatabase } from '@weir/db';
import { createFakeClock } from '@weir/testing';
import type { HandlerRegistry } from '../types';
import { drain, FakeQueue, linearFlow, publishFlow, runOf, type Tenant, trigger } from './harness';

const [orgId, ws, userId] = process.argv.slice(2) as [OrgId, WorkspaceId, UserId];
if (!orgId || !ws || !userId) {
  process.stderr.write('usage: e2e-failed-run.ts <orgId> <workspaceId> <userId>\n');
  process.exit(1);
}

const tenant: Tenant = {
  orgId,
  userId,
  ws,
  ctx: { orgId, workspaceIds: [ws], userId, actor: { kind: 'human', id: userId, label: 'E2E' } },
};

const definition = linearFlow([
  { id: 'lookup', name: 'Look up booking' },
  {
    id: 'check',
    name: 'Booking confirmed?',
    type: 'condition',
    cfg: { stepNodeId: 'lookup', field: 'status', op: 'eq', value: 'confirmed' },
  },
]);

const clock = createFakeClock(Date.now() - 10_000);
const queue = new FakeQueue(clock);
const handlers: HandlerRegistry = {
  code: {
    run: async () => {
      clock.advance(640);
      return { kind: 'completed', output: { status: 'confirmed', unit: '4B' } };
    },
  },
  condition: {
    run: async () => {
      clock.advance(1_200);
      return { kind: 'failed', error: 'Booking system unavailable', retryable: false };
    },
  },
};

try {
  await publishFlow(tenant, definition, { name: 'Late checkout confirmation' });
  const [runId] = await trigger(tenant, clock, queue, { reservationId: 'AA-26001' });
  if (!runId) throw new Error('The trigger event started no run.');
  await drain(queue, clock, { clock, random: () => 0.5, handlers, queue }, { untilIdle: true });
  const run = await runOf(tenant, runId);
  if (run.status !== 'failed') throw new Error(`Expected a failed run, got ${run.status}.`);
  process.stdout.write(`${runId}\n`);
} finally {
  await closeDatabase();
}
