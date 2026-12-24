// Wait-for-event end to end (BUILD_PLAN T4.3, SPEC FR-23, FR-73, §7.3 `wait.timeout`; D-77, D-98,
// D-132, D-134) against the real infra/postgres image, gateway and router, with a fake clock and
// the in-memory job queue: a wait parks with `wait_for`; the router resumes matching waiting runs
// in the publish transaction (correlation or data path); an event that arrived before the wait
// started completes it at once; the timeout fails the step and the run; one event resumes every
// run waiting on its correlation; a run the router cannot lock is resumed by the advancer.

import { cancelRun, retryRun } from '@weir/core';
import {
  type CorrelationId,
  closeDatabase,
  configureDatabase,
  type RunId,
  runMigrations,
  type StepId,
  schema,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish, type Router } from '@weir/gateway';
import { type EventMeta, QUEUE_NAMES } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { advance, waitTimeoutDue } from './advance';
import { EARLY_JOB_FLOOR_MS } from './clock';
import {
  drain,
  FakeQueue,
  ledgerOf,
  linearFlow,
  makeTenant,
  type NodeSpec,
  publishFlow,
  runOf,
  scriptedHandlers,
  stepsOf,
  type Tenant,
  trigger,
} from './test/harness';
import { timeoutRun } from './timeout';
import type { EngineDeps } from './types';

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

const REPLY = 'maintenance.dispatch.confirmed';

const prepare: NodeSpec = { id: 'prep', name: 'Prepare' };
const after: NodeSpec = { id: 'after', name: 'After the reply' };

function waitNode(match = 'correlationId', timeout = '10m'): NodeSpec {
  return { id: 'wait', type: 'wait', name: 'Await reply', cfg: { event: REPLY, match, timeout } };
}

function deps(): EngineDeps {
  return { clock, random: () => 0.5, handlers: scriptedHandlers().registry, queue };
}

/** Publishes `name` through the real gateway and router, as a person in the console. */
async function send(
  t: Tenant,
  data: Record<string, unknown>,
  options: { correlationId?: string; test?: boolean; meta?: EventMeta; name?: string } = {},
) {
  const result = await publish(
    t.ctx,
    {
      workspaceId: t.ws,
      name: options.name ?? REPLY,
      data,
      source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
      principal: { kind: 'session', userId: t.userId },
      ...(options.correlationId ? { correlationId: options.correlationId as CorrelationId } : {}),
      ...(options.test ? { test: true } : {}),
      ...(options.meta ? { meta: options.meta } : {}),
    },
    { clock, router: createFlowRouter({ queue }) },
  );
  if (!result.accepted) throw new Error(`Event blocked: ${result.event.reason}`);
  return result;
}

async function waitStep(t: Tenant, runId: RunId) {
  const step = (await stepsOf(t, runId)).find((s) => s.nodeId === 'wait');
  if (!step) throw new Error('no wait step');
  return step;
}

/** Starts one run of a flow with a wait and drives it until it parks. */
async function parkedRun(
  t: Tenant,
  data: Record<string, unknown> = { reservationId: 'AA-26001', workOrderId: 'WO-5012' },
) {
  const [runId] = await trigger(t, clock, queue, data);
  if (!runId) throw new Error('no run');
  await drain(queue, clock, deps());
  const run = await runOf(t, runId);
  return { runId, run };
}

describe('wait steps park and the router resumes them (T4.3)', () => {
  it('parks with wait_for and a wait.timeout job, then resumes in the publish transaction', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([prepare, waitNode(), after]));
    const { runId, run } = await parkedRun(t);

    expect(run.status).toBe('waiting');
    const step = await waitStep(t, runId);
    expect(step).toMatchObject({
      status: 'waiting',
      resumeAt: '2026-12-05T10:10:00.000Z',
      input: {
        event: REPLY,
        match: 'correlationId',
        timeout: '10m',
        until: '2026-12-05T10:10:00.000Z',
      },
    });
    expect(run.waitFor).toEqual({
      kind: 'wait',
      nodeId: 'wait',
      stepId: step.id,
      since: step.startedAt,
      event: REPLY,
      match: 'correlationId',
      key: run.correlationId,
      until: '2026-12-05T10:10:00.000Z',
    });
    expect(step.logs.map((l) => l.msg)).toContain(`Waiting for ${REPLY} in this correlation`);
    const [timeoutJob] = queue.pending(QUEUE_NAMES.waitTimeout, runId);
    expect(timeoutJob).toMatchObject({
      data: { runId, stepId: step.id },
      singletonKey: step.id,
      startAfter: Date.parse('2026-12-05T10:10:00.000Z'),
    });

    // Another correlation and another event name do not match.
    await send(t, { other: true });
    await send(t, { other: true }, { correlationId: run.correlationId, name: 'x.unrelated' });
    expect((await runOf(t, runId)).status).toBe('waiting');

    clock.advance(60_000);
    const reply = await send(
      t,
      { workOrderId: 'WO-5012', contractor: 'HomeFix London' },
      { correlationId: run.correlationId },
    );
    expect(reply.routed.resumedRunIds).toEqual([runId]);
    // Committed with the event: the run is running with the hand-over, its timeout job is gone
    // and a run.advance is queued.
    const resumed = await runOf(t, runId);
    expect(resumed.status).toBe('running');
    expect(resumed.waitFor).toMatchObject({
      resolution: { stepId: step.id, port: 'out', output: { eventId: reply.event.id } },
    });
    expect(queue.pending(QUEUE_NAMES.waitTimeout, runId)).toEqual([]);
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)).toHaveLength(1);

    await drain(queue, clock, deps(), { untilIdle: true });
    expect(await runOf(t, runId)).toMatchObject({ status: 'completed', waitFor: null });
    const done = await waitStep(t, runId);
    expect(done).toMatchObject({
      status: 'completed',
      port: 'out',
      output: {
        eventId: reply.event.id,
        event: REPLY,
        correlationId: run.correlationId,
        receivedAt: reply.event.ts,
        data: { workOrderId: 'WO-5012', contractor: 'HomeFix London' },
      },
    });
    expect(done.logs.map((l) => l.msg)).toEqual(
      expect.arrayContaining(['Resumed', `Received ${REPLY} (${reply.event.id})`]),
    );
    const ledger = await ledgerOf(t, runId);
    expect(ledger.map((e) => e.type)).toEqual([
      'run.started',
      'step.completed',
      'step.completed',
      'step.completed',
      'run.completed',
    ]);
    // D-95: the ledger names the step, never the received data.
    expect(JSON.stringify(ledger)).not.toContain('HomeFix');
  });

  it('completes at once when the event arrived before the wait started', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([prepare, waitNode(), after]));
    // An earlier reply in another chain never counts.
    await send(t, { early: 'other chain' });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    const queued = await runOf(t, runId);

    // The reply arrives while the run is still queued: no waiting run to resume yet.
    clock.advance(1_000);
    const early = await send(
      t,
      { contractor: 'HomeFix London' },
      {
        correlationId: queued.correlationId,
      },
    );
    expect(early.routed.resumedRunIds).toEqual([]);
    clock.advance(1_000);
    const later = await send(t, { contractor: 'Second' }, { correlationId: queued.correlationId });

    await drain(queue, clock, deps(), { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('completed');
    const step = await waitStep(t, runId);
    // The earliest matching event wins.
    expect(step.output).toMatchObject({
      eventId: early.event.id,
      data: { contractor: 'HomeFix London' },
    });
    expect(step.logs.map((l) => l.msg)).toContain(
      `${REPLY} (${early.event.id}) arrived before the wait started; continuing`,
    );
    expect(later.event.id).not.toBe(early.event.id);
    expect(queue.pending(QUEUE_NAMES.waitTimeout)).toEqual([]);
  });

  it('a second wait in the same run does not reuse the event the first one consumed', async () => {
    const t = await makeTenant();
    const second: NodeSpec = { ...waitNode(), id: 'wait2', name: 'Await second reply' };
    await publishFlow(t, linearFlow([waitNode(), second]));
    const { runId, run } = await parkedRun(t);
    const first = await send(t, { n: 1 }, { correlationId: run.correlationId });
    await drain(queue, clock, deps());
    const steps = await stepsOf(t, runId);
    expect(steps.map((s) => [s.nodeId, s.status])).toEqual([
      ['wait', 'completed'],
      ['wait2', 'waiting'],
    ]);
    clock.advance(1_000);
    const next = await send(t, { n: 2 }, { correlationId: run.correlationId });
    expect(next.routed.resumedRunIds).toEqual([runId]);
    await drain(queue, clock, deps());
    const done = await stepsOf(t, runId);
    expect(done.map((s) => (s.output as { eventId?: string } | null)?.eventId)).toEqual([
      first.event.id,
      next.event.id,
    ]);
  });

  it('times out: the step fails and the run fails with it; a late reply resumes nothing', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([prepare, waitNode('correlationId', '10m'), after]));
    const { runId, run } = await parkedRun(t);

    // A wait.timeout that fires early sleeps again.
    clock.set('2026-12-05T10:05:00.000Z');
    const step = await waitStep(t, runId);
    expect(await waitTimeoutDue(runId, step.id as StepId, deps())).toBe('not_due');
    expect(queue.pending(QUEUE_NAMES.waitTimeout, runId)).toHaveLength(1);

    const done = await drain(queue, clock, deps(), { untilIdle: true });
    expect(done.map((d) => [d.queue, d.result])).toEqual([[QUEUE_NAMES.waitTimeout, 'timed_out']]);
    expect(clock.now().toISOString()).toBe('2026-12-05T10:10:00.000Z');
    expect(await runOf(t, runId)).toMatchObject({
      status: 'failed',
      error: `Await reply: Timed out waiting for ${REPLY}`,
      waitFor: null,
    });
    const failed = await waitStep(t, runId);
    expect(failed).toMatchObject({ status: 'failed', error: `Timed out waiting for ${REPLY}` });
    expect((await ledgerOf(t, runId)).map((e) => e.type)).toEqual([
      'run.started',
      'step.completed',
      'step.failed',
      'run.failed',
    ]);

    const late = await send(t, {}, { correlationId: run.correlationId });
    expect(late.routed.resumedRunIds).toEqual([]);
    expect(await waitTimeoutDue(runId, step.id as StepId, deps())).toBe('inactive');
  });

  it('one event resumes every run waiting on its correlation', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode(), after]), { name: 'First' });
    await publishFlow(t, linearFlow([prepare, waitNode()]), { name: 'Second' });
    const runIds = await trigger(t, clock, queue);
    expect(runIds).toHaveLength(2);
    await drain(queue, clock, deps());
    const [a, b] = await Promise.all(runIds.map((id) => runOf(t, id)));
    if (!a || !b) throw new Error('missing runs');
    expect([a.status, b.status]).toEqual(['waiting', 'waiting']);
    expect(a.correlationId).toBe(b.correlationId);

    const reply = await send(t, { ok: true }, { correlationId: a.correlationId });
    expect([...reply.routed.resumedRunIds].sort()).toEqual([...runIds].sort());
    await drain(queue, clock, deps(), { untilIdle: true });
    for (const id of runIds) {
      expect((await runOf(t, id)).status).toBe('completed');
      expect((await waitStep(t, id)).output).toMatchObject({ eventId: reply.event.id });
    }
  });

  it('matches on a data path: the same value as the trigger event, in any correlation', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode('data.workOrderId')]));
    const { runId, run } = await parkedRun(t);
    expect(run.waitFor).toMatchObject({ match: 'data.workOrderId', key: '"WO-5012"' });
    expect((await waitStep(t, runId)).logs.map((l) => l.msg)).toContain(
      `Waiting for ${REPLY} with the same data.workOrderId`,
    );

    expect((await send(t, { workOrderId: 'WO-9999' })).routed.resumedRunIds).toEqual([]);
    expect((await send(t, { workOrderId: { id: 'WO-5012' } })).routed.resumedRunIds).toEqual([]);
    const hit = await send(t, { workOrderId: 'WO-5012' });
    expect(hit.routed.resumedRunIds).toEqual([runId]);
    expect(hit.event.correlationId).not.toBe(run.correlationId);
    await drain(queue, clock, deps(), { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('completed');
  });

  it('fails the step when the trigger event has no value at the data path', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode('data.workOrderId')]));
    const { runId } = await parkedRun(t, { reservationId: 'AA-26001' });
    expect(await runOf(t, runId)).toMatchObject({
      status: 'failed',
      error:
        'Await reply: The trigger event has no text, number or true or false value at data.workOrderId, so no event can match this wait.',
    });
    expect(queue.pending(QUEUE_NAMES.waitTimeout)).toEqual([]);
  });

  it('ignores test events for live runs and events the run emitted itself', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode()]));
    const { runId, run } = await parkedRun(t);
    const asTest = await send(t, {}, { correlationId: run.correlationId, test: true });
    expect(asTest.routed.resumedRunIds).toEqual([]);
    const own = await send(t, {}, { correlationId: run.correlationId, meta: { fromRun: runId } });
    expect(own.routed.resumedRunIds).toEqual([]);
    expect((await runOf(t, runId)).status).toBe('waiting');
  });

  it('a run the router cannot lock is resumed by the advancer, also when its timeout fires first', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode()]));
    const { runId, run } = await parkedRun(t);
    const stepId = (await waitStep(t, runId)).id as StepId;

    // Another transaction holds the run row while the reply is published.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = withTenant(t.ctx, async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for('update');
      locked();
      await held;
    });
    await isLocked;
    const reply = await send(t, { ok: 1 }, { correlationId: run.correlationId });
    release();
    await holder;

    // Matched but not handed over: still waiting, with a run.advance queued for it.
    expect(reply.routed.resumedRunIds).toEqual([runId]);
    expect((await runOf(t, runId)).status).toBe('waiting');
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)).toHaveLength(1);

    // The timeout fires before that advance is worked: the reply arrived in time, so it wins.
    await queue.cancelQueued(null, QUEUE_NAMES.runAdvance, runId);
    clock.set('2026-12-05T10:20:00.000Z');
    expect(await waitTimeoutDue(runId, stepId, deps())).toBe('resumed');
    await drain(queue, clock, deps(), { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('completed');
    expect((await waitStep(t, runId)).output).toMatchObject({ eventId: reply.event.id });
  });

  it('the advancer resumes a waiting run whose event the router could not hand over', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode(), after]));
    const { runId, run } = await parkedRun(t);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = withTenant(t.ctx, async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for('update');
      locked();
      await held;
    });
    await isLocked;
    const reply = await send(t, {}, { correlationId: run.correlationId });
    release();
    await holder;
    expect(await advance(runId, deps())).toBe('moved');
    expect((await waitStep(t, runId)).output).toMatchObject({ eventId: reply.event.id });
    expect(queue.pending(QUEUE_NAMES.waitTimeout, runId)).toEqual([]);
    // A spurious advance on a run waiting with nothing arrived leaves it parked.
    const other = await parkedRun(t);
    expect(await advance(other.runId, deps())).toBe('parked');
  });

  it('a retried wait starts over with a new timeout; cancelling a waiting run leaves the timeout job inert', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode('correlationId', '10m'), after]));
    const { runId, run } = await parkedRun(t);
    await drain(queue, clock, deps(), { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('failed');

    const builder = { tenant: t.ctx, role: 'builder' };
    clock.set('2026-12-05T10:30:00.000Z');
    await retryRun(builder, t.ws, runId, { queue, now: () => clock.now() });
    await drain(queue, clock, deps());
    const again = await runOf(t, runId);
    expect(again.status).toBe('waiting');
    // The re-parked step no longer carries its last failure (Phase 4 review).
    expect(await waitStep(t, runId)).toMatchObject({
      status: 'waiting',
      error: null,
      endedAt: null,
    });
    expect(again.waitFor).toMatchObject({
      since: '2026-12-05T10:30:00.000Z',
      until: '2026-12-05T10:40:00.000Z',
    });
    const reply = await send(t, {}, { correlationId: run.correlationId });
    expect(reply.routed.resumedRunIds).toEqual([runId]);
    await drain(queue, clock, deps());
    expect((await runOf(t, runId)).status).toBe('completed');

    const other = await parkedRun(t);
    const stepId = (await waitStep(t, other.runId)).id as StepId;
    await cancelRun(builder, t.ws, other.runId, { queue, now: () => clock.now() });
    // The cancel deletes the queued timeout job (Phase 4 review).
    expect(queue.pending(QUEUE_NAMES.waitTimeout, other.runId)).toEqual([]);
    clock.set('2026-12-05T11:00:00.000Z');
    expect(await waitTimeoutDue(other.runId, stepId, deps())).toBe('inactive');
    expect((await runOf(t, other.runId)).status).toBe('cancelled');
  });

  it('a wait.timeout waits for a publish in flight: an event that arrived in time resumes the run', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode('correlationId', '10m'), after]));
    const { runId, run } = await parkedRun(t);
    const stepId = (await waitStep(t, runId)).id as StepId;

    // The reply is published just before the timeout; its router is held inside the publish
    // transaction (the event is stored, not committed, the workspace's publish lock is held).
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inRouter = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const inner = createFlowRouter({ queue });
    const held: Router = {
      route: async (tx, tenant, event) => {
        entered();
        await gate;
        return inner.route(tx, tenant, event);
      },
    };
    clock.set('2026-12-05T10:09:59.000Z');
    const publishing = publish(
      t.ctx,
      {
        workspaceId: t.ws,
        name: REPLY,
        data: {},
        source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
        principal: { kind: 'session', userId: t.userId },
        correlationId: run.correlationId as CorrelationId,
      },
      { clock, router: held },
    );
    await inRouter;

    // The timeout fires meanwhile: it holds the run and must wait for the publish to finish.
    clock.set('2026-12-05T10:10:00.000Z');
    let settled = false;
    const timingOut = waitTimeoutDue(runId, stepId, deps()).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(settled).toBe(false);
    release();
    const reply = await publishing;
    if (!reply.accepted) throw new Error('blocked');

    expect(await timingOut).toBe('resumed');
    expect((await waitStep(t, runId)).output).toMatchObject({ eventId: reply.event.id });
    await drain(queue, clock, deps(), { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('completed');
  });

  it('a wait.timeout that fires early by our clock sleeps at least the floor (Phase 4 review)', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode('correlationId', '10m'), after]));
    const { runId } = await parkedRun(t);
    const stepId = (await waitStep(t, runId)).id as StepId;
    await queue.cancelQueued(null, QUEUE_NAMES.waitTimeout, stepId);

    clock.set('2026-12-05T10:09:59.800Z');
    expect(await waitTimeoutDue(runId, stepId, deps())).toBe('not_due');
    expect(queue.pending(QUEUE_NAMES.waitTimeout, runId).map((j) => j.startAfter)).toEqual([
      Date.parse('2026-12-05T10:09:59.800Z') + EARLY_JOB_FLOOR_MS,
    ]);
  });

  it('a run that times out while parked at a wait deletes its wait.timeout job (Phase 4 review)', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([waitNode('correlationId', '1h'), after]));
    const { runId } = await parkedRun(t);
    expect(queue.pending(QUEUE_NAMES.waitTimeout, runId)).toHaveLength(1);
    clock.set('2026-12-05T10:31:00.000Z');
    expect(await timeoutRun(runId, deps())).toBe('timed_out');
    expect(queue.pending(QUEUE_NAMES.waitTimeout, runId)).toEqual([]);
  });
});
