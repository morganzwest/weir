// Run flow and For each against the real infra/postgres image, gateway and router (D-244 to
// D-249): a parent starts child runs through gateway.publish(), parks while it waits, is woken
// when they finish, and reads their outputs; failures fail the step or are reported; detached
// children run on their own; the parent's timeout cancels the children it waits for; test runs
// start test children.

import {
  closeDatabase,
  configureDatabase,
  type RunId,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import {
  CALL_COPY,
  DEFAULT_FLOW_SETTINGS,
  type FlowDefinition,
  flowDefinitionSchema,
  QUEUE_NAMES,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { foreachHandler, subflowHandler } from './handlers/call';
import {
  drain,
  FakeQueue,
  makeTenant,
  publishFlow,
  runOf,
  stepsOf,
  type Tenant,
  TRIGGER_EVENT,
  trigger,
} from './test/harness';
import type { EngineDeps, HandlerRegistry } from './types';

const { runs } = schema;

let pg: TestPostgres;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
let queue: FakeQueue;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

beforeEach(() => {
  clock.set('2026-12-05T10:00:00.000Z');
  queue = new FakeQueue(clock);
});

const UNIT_CHECK = 'flow.unit_check';

/** The child: "Called by a flow" with a required unitId; its code step fails for unit "BAD". */
function childFlow(extra: { delay?: string } = {}): FlowDefinition {
  const trigger = {
    kind: 'flow',
    name: UNIT_CHECK,
    fields: [{ name: 'unitId', type: 'string', required: true }],
  };
  const nodes: Record<string, unknown>[] = [
    { id: 't', type: 'trigger', name: 'Called', x: 0, y: 0, cfg: trigger },
  ];
  if (extra.delay) {
    nodes.push({
      id: 'd',
      type: 'delay',
      name: 'Hold',
      x: 0,
      y: 100,
      cfg: { duration: extra.delay },
    });
  }
  nodes.push({ id: 'w', type: 'code', name: 'Check', x: 0, y: 200, cfg: { source: 'x' } });
  const ids = nodes.map((n) => n.id as string);
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger,
    // Longer than any parent's, so a parent's timeout is what ends a waiting child here.
    settings: { ...DEFAULT_FLOW_SETTINGS, retries: 0, timeoutMinutes: 600 },
    nodes,
    edges: ids.slice(1).map((to, i) => ({
      id: `${ids[i]}-${to}-out`,
      from: ids[i],
      to,
      port: 'out',
    })),
  });
}

/** The parent: trigger -> call step -> "After". */
function parentFlow(
  call: Record<string, unknown>,
  settings: Partial<typeof DEFAULT_FLOW_SETTINGS> = {},
): FlowDefinition {
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger: { kind: 'event', name: TRIGGER_EVENT },
    settings: { ...DEFAULT_FLOW_SETTINGS, retries: 0, ...settings },
    nodes: [
      {
        id: 't',
        type: 'trigger',
        name: 'Trigger',
        x: 0,
        y: 0,
        cfg: { kind: 'event', name: TRIGGER_EVENT },
      },
      { id: 'c', name: 'Call', x: 0, y: 100, ...call },
      { id: 'a', type: 'code', name: 'After', x: 0, y: 200, cfg: { source: 'x' } },
    ],
    edges: [
      { id: 't-c-out', from: 't', to: 'c', port: 'out' },
      { id: 'c-a-out', from: 'c', to: 'a', port: 'out' },
    ],
  });
}

interface Recorded {
  registry: HandlerRegistry;
  /** What "After" read from the call step. */
  after: unknown[];
  /** unitIds the child's code step saw. */
  checked: unknown[];
}

function handlers(): Recorded {
  const after: unknown[] = [];
  const checked: unknown[] = [];
  const registry: HandlerRegistry = {
    subflow: subflowHandler,
    foreach: foreachHandler,
    code: {
      run: async (node, context) => {
        if (node.name === 'After') {
          after.push(context.steps.Call);
          return { kind: 'completed', output: {} };
        }
        const unitId = context.event.data.unitId;
        checked.push(unitId);
        if (unitId === 'BAD') return { kind: 'failed', error: 'Unit not found', retryable: false };
        return { kind: 'completed', output: { checked: unitId } };
      },
    },
  };
  return { registry, after, checked };
}

function deps(registry: HandlerRegistry): EngineDeps {
  return { clock, random: () => 0.5, handlers: registry, queue };
}

async function childrenOf(t: Tenant, parent: RunId) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select()
      .from(runs)
      .where(eq(runs.parentRunId, parent))
      .orderBy(asc(runs.parentItem), asc(runs.createdAt)),
  );
}

async function setup(
  call: Record<string, unknown>,
  options: { delay?: string; settings?: Partial<typeof DEFAULT_FLOW_SETTINGS> } = {},
) {
  const t = await makeTenant();
  const child = await publishFlow(t, childFlow(options), { name: 'Unit check' });
  const withFlow = { ...call, cfg: { ...(call.cfg as object), flowId: child } };
  const parent = await publishFlow(t, parentFlow(withFlow, options.settings), {
    name: 'Late checkout',
  });
  return { t, child, parent };
}

describe('Run flow (D-244, D-246)', () => {
  it('starts the child, parks while it runs, and continues with its output', async () => {
    const { t, child } = await setup({
      type: 'subflow',
      cfg: { input: { unitId: '{{ event.data.reservationId }}' } },
    });
    const rec = handlers();
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps(rec.registry), { untilIdle: true });

    const parent = await runOf(t, runId);
    expect(parent.status).toBe('completed');
    const [childRun, ...more] = await childrenOf(t, runId);
    expect(more).toEqual([]);
    expect(childRun).toMatchObject({
      flowId: child,
      status: 'completed',
      parentWaits: true,
      parentAttempt: 1,
      parentItem: null,
      hop: 1,
      correlationId: parent.correlationId,
      test: false,
    });
    expect(rec.checked).toEqual(['AA-26001']);
    expect(rec.after).toEqual([
      { runId: childRun?.id, status: 'completed', output: { checked: 'AA-26001' }, error: null },
    ]);
    const callStep = (await stepsOf(t, runId)).find((s) => s.name === 'Call');
    expect(callStep).toMatchObject({ status: 'completed', attempt: 1 });
    expect(callStep?.logs.map((l) => l.msg)).toContain(CALL_COPY.step.started('Unit check'));
  });

  it('fails the step when the child fails, or reports it with onFailure continue', async () => {
    const failing = await setup({ type: 'subflow', cfg: { input: { unitId: 'BAD' } } });
    const rec = handlers();
    const [failedRun] = await trigger(failing.t, clock, queue);
    await drain(queue, clock, deps(rec.registry), { untilIdle: true });
    const failed = await runOf(failing.t, failedRun as RunId);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('Unit check failed');

    const lenient = await setup({
      type: 'subflow',
      cfg: { input: { unitId: 'BAD' }, onFailure: 'continue' },
    });
    const rec2 = handlers();
    const [keptRun] = await trigger(lenient.t, clock, queue);
    await drain(queue, clock, deps(rec2.registry), { untilIdle: true });
    expect((await runOf(lenient.t, keptRun as RunId)).status).toBe('completed');
    expect(rec2.after).toEqual([expect.objectContaining({ status: 'failed', output: null })]);
  });

  it('detached: moves on at once; the child runs on its own and wakes nobody', async () => {
    const { t } = await setup({
      type: 'subflow',
      cfg: { input: { unitId: 'U-1' }, mode: 'detach' },
    });
    const rec = handlers();
    const [runId] = await trigger(t, clock, queue);
    await drain(queue, clock, deps(rec.registry), { untilIdle: true });
    expect((await runOf(t, runId as RunId)).status).toBe('completed');
    const [childRun] = await childrenOf(t, runId as RunId);
    expect(childRun).toMatchObject({ status: 'completed', parentWaits: false });
    expect(rec.after).toEqual([{ runId: childRun?.id, status: 'started' }]);
  });

  it('the parent timing out cancels the child it waits for (FR-77, D-246)', async () => {
    const { t } = await setup(
      { type: 'subflow', cfg: { input: { unitId: 'U-1' } } },
      { delay: '2h', settings: { timeoutMinutes: 30 } },
    );
    const rec = handlers();
    const [runId] = await trigger(t, clock, queue);
    await drain(queue, clock, deps(rec.registry), { untilIdle: true, followTimeouts: true });
    const parent = await runOf(t, runId as RunId);
    expect(parent.status).toBe('failed');
    const [childRun] = await childrenOf(t, runId as RunId);
    expect(childRun).toMatchObject({ status: 'cancelled', error: CALL_COPY.step.parentEnded });
    expect(rec.checked).toEqual([]);
  });

  it('starts test children for a test run (D-249)', async () => {
    const { t } = await setup({ type: 'subflow', cfg: { input: { unitId: 'U-1' } } });
    const rec = handlers();
    const result = await publish(
      t.ctx,
      {
        workspaceId: t.ws,
        name: TRIGGER_EVENT,
        data: { reservationId: 'AA-1' },
        source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
        principal: { kind: 'session', userId: t.userId },
        test: true,
      },
      { clock, router: createFlowRouter({ queue }) },
    );
    const [runId] = result.routed.runIds as RunId[];
    await drain(queue, clock, deps(rec.registry), { untilIdle: true });
    expect((await runOf(t, runId as RunId)).status).toBe('completed');
    const [childRun] = await childrenOf(t, runId as RunId);
    expect(childRun).toMatchObject({ test: true, status: 'completed' });
  });
});

describe('For each (D-247)', () => {
  const units = ['U1', 'U2', 'U3', 'U4', 'U5'];

  it('runs the flow once per item, at most `concurrency` at once, and reports each', async () => {
    const { t } = await setup({
      type: 'foreach',
      cfg: { items: '{{ event.data.units }}', input: { unitId: '{{ item }}' }, concurrency: 2 },
    });
    const rec = handlers();
    const [runId] = await trigger(t, clock, queue, { units });
    await drain(queue, clock, deps(rec.registry), { untilIdle: true });

    expect((await runOf(t, runId as RunId)).status).toBe('completed');
    const children = await childrenOf(t, runId as RunId);
    expect(children.map((c) => c.parentItem)).toEqual([0, 1, 2, 3, 4]);
    expect(children.every((c) => c.status === 'completed' && c.parentWaits)).toBe(true);
    expect([...rec.checked].sort()).toEqual(units);
    const [output] = rec.after as { items: { index: number; output: unknown }[]; total: number }[];
    expect(output).toMatchObject({ total: 5, completed: 5, failed: 0 });
    expect(output?.items.map((i) => i.output)).toEqual(units.map((u) => ({ checked: u })));
    // Never more than two started before one finished.
    const logs = (await stepsOf(t, runId as RunId)).find((s) => s.name === 'Call')?.logs ?? [];
    const startedCounts = logs
      .map((l) => /^Started (\d+) runs? of/.exec(l.msg)?.[1])
      .filter(Boolean)
      .map(Number);
    expect(Math.max(...startedCounts)).toBeLessThanOrEqual(2);
    expect(startedCounts.reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('fails the step when an item fails, or reports it with onItemFailure continue', async () => {
    const strict = await setup({
      type: 'foreach',
      cfg: { items: '{{ event.data.units }}', input: { unitId: '{{ item }}' } },
    });
    const rec = handlers();
    const [failedRun] = await trigger(strict.t, clock, queue, { units: ['U1', 'BAD', 'U3'] });
    await drain(queue, clock, deps(rec.registry), { untilIdle: true });
    const failed = await runOf(strict.t, failedRun as RunId);
    expect(failed.status).toBe('failed');
    expect(failed.error).toContain('1 of 3 items failed. Item 2');

    const lenient = await setup({
      type: 'foreach',
      cfg: {
        items: '{{ event.data.units }}',
        input: { unitId: '{{ item }}' },
        onItemFailure: 'continue',
      },
    });
    const rec2 = handlers();
    const [keptRun] = await trigger(lenient.t, clock, queue, { units: ['U1', 'BAD', 'U3'] });
    await drain(queue, clock, deps(rec2.registry), { untilIdle: true });
    expect((await runOf(lenient.t, keptRun as RunId)).status).toBe('completed');
    expect(rec2.after).toEqual([expect.objectContaining({ total: 3, completed: 2, failed: 1 })]);
  });

  it('refuses a list longer than the step allows, starting nothing', async () => {
    const { t } = await setup({
      type: 'foreach',
      cfg: { items: '{{ event.data.units }}', input: { unitId: '{{ item }}' }, maxItems: 3 },
    });
    const rec = handlers();
    const [runId] = await trigger(t, clock, queue, { units });
    await drain(queue, clock, deps(rec.registry), { untilIdle: true });
    const run = await runOf(t, runId as RunId);
    expect(run.status).toBe('failed');
    expect(run.error).toContain(CALL_COPY.step.tooMany(5, 3));
    expect(await childrenOf(t, runId as RunId)).toEqual([]);
    expect(queue.pending(QUEUE_NAMES.runStart)).toEqual([]);
  });
});
