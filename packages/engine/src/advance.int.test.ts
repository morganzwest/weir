// The run advancer against the real infra/postgres image, roles and migrations, with a fake clock
// and an in-memory job queue (BUILD_PLAN T2.4, SPEC §3.4, §7.3, FR-70..77, NFR-04, D-104):
// happy path, retry then success, retries exhausted, cancel race, memoised resume, concurrency
// queueing, timeout, delays, parking, and an attempt interrupted mid-step.

import {
  closeDatabase,
  configureDatabase,
  type RunId,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { QUEUE_NAMES, RUN_COPY } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { advance, resumeWaitingStep } from './advance';
import { scheduleAdvance } from './lifecycle';
import {
  drain,
  FakeQueue,
  ledgerOf,
  linearFlow,
  makeTenant,
  publishFlow,
  runOf,
  scriptedHandlers,
  stepsOf,
  type Tenant,
  trigger,
} from './test/harness';
import type { EngineDeps, StepOutcome } from './types';

const { runs, steps } = schema;

let pg: TestPostgres;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
let queue: FakeQueue;

function depsWith(registry: EngineDeps['handlers'], extra: Partial<EngineDeps> = {}): EngineDeps {
  return { clock, random: () => 0.5, handlers: registry, queue, ...extra };
}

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

const failing = (error: string, retryable = true): StepOutcome =>
  ({ kind: 'failed', error, retryable }) as const;

describe('run advancement (SPEC §3.4)', () => {
  it('runs every step once in graph order, checkpoints outputs and finishes on the ledger', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow([
        { id: 'a', name: 'Look up reservation' },
        { id: 'b', name: 'Check readiness' },
      ]),
    );
    const rec = scriptedHandlers({
      a: () => ({ kind: 'completed', output: { unit: '4B' }, input: { key: 'AA-26001' } }),
    });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, depsWith(rec.registry), { untilIdle: true });

    const run = await runOf(t, runId);
    expect(run).toMatchObject({ status: 'completed', error: null, cursor: 'b' });
    expect(run.startedAt).toBe('2026-12-05T10:00:00.000Z');
    expect(run.endedAt).toBe('2026-12-05T10:00:00.000Z');
    expect(run.deadlineAt).toBe('2026-12-05T10:30:00.000Z');
    expect(rec.calls).toEqual([
      { nodeId: 'a', attempt: 1, key: `${runId}:a:1` },
      { nodeId: 'b', attempt: 1, key: `${runId}:b:1` },
    ]);
    // Later steps read earlier checkpoints by name, and the trigger event.
    expect(rec.seen.b?.steps).toEqual({ 'Look up reservation': { unit: '4B' } });
    expect(rec.seen.b?.eventData).toEqual({ reservationId: 'AA-26001' });

    const stepRows = await stepsOf(t, runId);
    expect(stepRows.map((s) => [s.nodeId, s.status, s.attempt, s.port, s.memoised])).toEqual([
      ['a', 'completed', 1, 'out', false],
      ['b', 'completed', 1, 'out', false],
    ]);
    expect(stepRows[0]?.output).toEqual({ unit: '4B' });
    expect(stepRows[0]?.input).toEqual({ key: 'AA-26001' });
    expect(stepRows[0]?.logs.map((l) => l.msg)).toEqual([
      'Step started',
      'Completed, checkpoint saved',
    ]);

    const ledger = await ledgerOf(t, runId);
    expect(ledger.map((e) => e.type)).toEqual([
      'run.started',
      'step.completed',
      'step.completed',
      'run.completed',
    ]);
    expect(ledger[0]).toMatchObject({
      summary: `Late checkout v1 started by guest.checkout.late_request`,
      actor: { kind: 'flow', label: 'Late checkout' },
    });
    expect(ledger[1]?.summary).toBe('Look up reservation completed');
    expect(ledger[1]?.payload).toMatchObject({ runId, nodeId: 'a', attempt: 1, port: 'out' });
    expect(ledger[1]?.payload.outputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(ledger[3]?.summary).toBe('Late checkout completed in 0 ms');
    // Nothing is left to do.
    expect(queue.pending(QUEUE_NAMES.runAdvance)).toEqual([]);
    expect(queue.pending(QUEUE_NAMES.runTimeout, runId)).toHaveLength(1);
  });

  it('retries a failed attempt with exponential backoff and the same idempotency key, then succeeds (ADR 0007)', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a', name: 'Refund' }], { retries: 3 }));
    const rec = scriptedHandlers({
      a: (attempt) =>
        attempt < 3 ? failing('Payments service unavailable') : { kind: 'completed', output: {} },
    });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, depsWith(rec.registry), { untilIdle: true });

    expect((await runOf(t, runId)).status).toBe('completed');
    expect(rec.calls.map((c) => c.attempt)).toEqual([1, 2, 3]);
    expect(rec.calls.map((c) => c.key)).toEqual([`${runId}:a:1`, `${runId}:a:1`, `${runId}:a:1`]);
    // 1 s then 2 s (random 0.5 = no jitter).
    expect(clock.now().toISOString()).toBe('2026-12-05T10:00:03.000Z');
    const [step] = await stepsOf(t, runId);
    expect(step).toMatchObject({
      status: 'completed',
      attempt: 3,
      error: 'Payments service unavailable',
    });
    expect(step?.logs.map((l) => l.msg)).toEqual([
      'Step started',
      'Attempt 1 failed: Payments service unavailable',
      'Retrying in 1s (backoff)',
      'Attempt 2 started',
      'Attempt 2 failed: Payments service unavailable',
      'Retrying in 2s (backoff)',
      'Attempt 3 started',
      'Completed, checkpoint saved',
    ]);
    const ledger = await ledgerOf(t, runId);
    expect(ledger.map((e) => e.type)).toEqual([
      'run.started',
      'step.retry',
      'step.retry',
      'step.completed',
      'run.completed',
    ]);
    expect(ledger[1]?.summary).toBe('Refund attempt 1 failed, retrying');
    expect(ledger[1]?.payload).toMatchObject({
      error: 'Payments service unavailable',
      delayMs: 1000,
    });
  });

  it('fails the step and the run when retries run out, using the step override', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow(
        [
          { id: 'a', name: 'Refund', cfg: { source: 'export default () => 1', retries: 1 } },
          { id: 'b' },
        ],
        { retries: 5 },
      ),
    );
    const rec = scriptedHandlers({ a: () => failing('Card declined by issuer') });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, depsWith(rec.registry), { untilIdle: true });

    expect(rec.calls.map((c) => c.nodeId)).toEqual(['a', 'a']);
    const run = await runOf(t, runId);
    expect(run).toMatchObject({ status: 'failed', error: 'Refund: Card declined by issuer' });
    expect(run.endedAt).toBe('2026-12-05T10:00:01.000Z');
    expect((await stepsOf(t, runId)).map((s) => [s.nodeId, s.status, s.attempt])).toEqual([
      ['a', 'failed', 2],
    ]);
    const ledger = await ledgerOf(t, runId);
    expect(ledger.map((e) => e.type)).toEqual([
      'run.started',
      'step.retry',
      'step.failed',
      'run.failed',
    ]);
    expect(ledger[2]?.summary).toBe('Refund failed after 2 attempts');
    // Errors stay out of summaries (they can quote data) and in the redactable payload.
    expect(ledger[3]?.summary).toBe('Late checkout failed in 1 s');
    expect(ledger[3]?.payload).toMatchObject({ error: 'Refund: Card declined by issuer' });
  });

  it('does not retry a failure that cannot heal, and fails runs whose step has no handler', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }], { retries: 3 }));
    const rec = scriptedHandlers({ a: () => failing('Amount must be positive', false) });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, depsWith(rec.registry), { untilIdle: true });
    expect(rec.calls).toHaveLength(1);
    expect((await runOf(t, runId)).status).toBe('failed');

    const [second] = await trigger(t, clock, queue, { reservationId: 'AA-26002' });
    if (!second) throw new Error('no run');
    await drain(queue, clock, depsWith({}), { untilIdle: true });
    expect(await runOf(t, second)).toMatchObject({
      status: 'failed',
      error: `Step a: ${RUN_COPY.noHandler('code')}`,
    });
  });

  it('treats a thrown error or an unstorable output as a failed attempt', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }], { retries: 1 }));
    const rec = scriptedHandlers({
      a: (attempt) => {
        if (attempt === 1) throw new Error('socket hang up');
        return { kind: 'completed', output: { at: 1n } as unknown };
      },
    });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, depsWith(rec.registry), { untilIdle: true });
    const [step] = await stepsOf(t, runId);
    expect(step?.logs.map((l) => l.msg)).toContain(`Attempt 1 failed: ${RUN_COPY.unexpected}`);
    expect(await runOf(t, runId)).toMatchObject({
      status: 'failed',
      error: 'Step a: The step returned a value that cannot be stored.',
    });
  });

  it('discards the outcome of a step that finishes after the run was cancelled', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }]));
    let release: (outcome: StepOutcome) => void = () => {};
    let started: () => void = () => {};
    const executing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const rec = scriptedHandlers({
      a: () =>
        new Promise<StepOutcome>((resolve) => {
          release = resolve;
          started();
        }),
    });
    const deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps, { maxJobs: 2 }); // run.start, then past the trigger
    const job = queue.takeDue();
    expect(job?.queue).toBe(QUEUE_NAMES.runAdvance);
    const advancing = advance(runId, deps);
    await executing;

    // Cancel (FR-75) commits while step a executes outside any transaction.
    await withTenant(t.ctx, async (tx) => {
      await tx
        .update(runs)
        .set({
          status: 'cancelled',
          error: 'Cancelled by a person',
          endedAt: clock.now().toISOString(),
        })
        .where(eq(runs.id, runId));
      await tx
        .update(steps)
        .set({ status: 'failed', error: 'Cancelled by a person', leaseUntil: null })
        .where(and(eq(steps.runId, runId), eq(steps.nodeId, 'a')));
    });
    release({ kind: 'completed', output: { refunded: true } });
    expect(await advancing).toBe('discarded');

    const [step] = await stepsOf(t, runId);
    expect(step).toMatchObject({ status: 'failed', output: null });
    expect((await runOf(t, runId)).status).toBe('cancelled');
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)).toEqual([]);
    expect((await ledgerOf(t, runId)).map((e) => e.type)).toEqual(['run.started']);
    expect(rec.calls.map((c) => c.nodeId)).toEqual(['a']);
  });

  it('resumes from the failed step without running memoised steps again', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }, { id: 'c' }], { retries: 0 }));
    let fixed = false;
    const rec = scriptedHandlers({
      b: () => (fixed ? { kind: 'completed', output: { ok: true } } : failing('Upstream 500')),
    });
    const deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps, { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('failed');

    // What "Retry from failed step" (packages/core retryRun, FR-75) leaves behind.
    fixed = true;
    clock.advance(60_000);
    await withTenant(t.ctx, async (tx) => {
      await tx
        .update(steps)
        .set({ memoised: true })
        .where(and(eq(steps.runId, runId), eq(steps.status, 'completed')));
      await tx
        .update(steps)
        .set({
          status: 'retrying',
          firstAttempt: 2,
          resumeAt: clock.now().toISOString(),
          endedAt: null,
        })
        .where(and(eq(steps.runId, runId), eq(steps.nodeId, 'b')));
      await tx
        .update(runs)
        .set({ status: 'queued', error: null, endedAt: null })
        .where(eq(runs.id, runId));
    });
    await queue.send(null, QUEUE_NAMES.runStart, { runId }, { singletonKey: runId });
    await drain(queue, clock, deps, { untilIdle: true });

    // A manual retry starts a new series, with a new key (ADR 0007).
    expect(rec.calls.map((c) => c.key)).toEqual([
      `${runId}:a:1`,
      `${runId}:b:1`,
      `${runId}:b:2`,
      `${runId}:c:1`,
    ]);
    const run = await runOf(t, runId);
    expect(run).toMatchObject({ status: 'completed', startedAt: '2026-12-05T10:00:00.000Z' });
    expect(run.deadlineAt).toBe('2026-12-05T10:31:00.000Z');
    expect((await stepsOf(t, runId)).map((s) => [s.nodeId, s.status, s.memoised])).toEqual([
      ['a', 'completed', true],
      ['b', 'completed', false],
      ['c', 'completed', false],
    ]);
    // One run.started only: admission after a retry is not a new start.
    expect((await ledgerOf(t, runId)).filter((e) => e.type === 'run.started')).toHaveLength(1);
  });

  it('moves past a checkpointed step at the cursor instead of executing it (memoised)', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }]));
    const rec = scriptedHandlers();
    const deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps, { untilIdle: true, maxJobs: 3 }); // start, trigger, then a
    expect(rec.calls.map((c) => c.nodeId)).toEqual(['a']);
    // A redelivered job for the same position (cursor moved back onto the checkpoint).
    await withTenant(t.ctx, (tx) => tx.update(runs).set({ cursor: 'a' }).where(eq(runs.id, runId)));
    expect(await advance(runId, deps)).toBe('moved');
    await drain(queue, clock, deps, { untilIdle: true });
    expect(rec.calls.map((c) => c.nodeId)).toEqual(['a', 'b']);
    expect((await runOf(t, runId)).status).toBe('completed');
  });

  it('re-executes an attempt whose worker stopped mid-step only after its lease, with the same key', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }]));
    let first = true;
    let lateResult: (o: StepOutcome) => void = () => {};
    const rec = scriptedHandlers({
      a: () => {
        if (first) {
          first = false;
          // The "crashed" worker: never answers in time.
          return new Promise<StepOutcome>((resolve) => {
            lateResult = resolve;
          });
        }
        return { kind: 'completed', output: { second: true } };
      },
    });
    const deps = depsWith(rec.registry, { leaseGraceMs: 5_000 });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps, { maxJobs: 2 }); // run.start, then past the trigger
    queue.takeDue(); // the worker took run.advance ...
    const crashed = advance(runId, deps); // ... and stopped responding inside step a
    await new Promise((resolve) => setTimeout(resolve, 200));

    // A redelivered job inside the lease leaves the attempt alone.
    expect(await advance(runId, deps)).toBe('busy');
    expect(rec.calls).toHaveLength(1);
    // After the lease (60 s limit + 5 s grace) another worker executes the same attempt.
    clock.advance(65_000);
    await drain(queue, clock, deps, { untilIdle: true });
    expect(rec.calls.map((c) => c.key)).toEqual([`${runId}:a:1`, `${runId}:a:1`, `${runId}:b:1`]);
    expect((await runOf(t, runId)).status).toBe('completed');
    const [step] = await stepsOf(t, runId);
    // The crashed worker may have sent its request (ADR 0007).
    expect(step).toMatchObject({
      attempt: 1,
      maybeAppliedAttempt: 1,
      output: { second: true },
    });
    expect(step?.logs.map((l) => l.msg)).toContain('Attempt 1 restarted after an interruption');
    // The stale worker's late answer is thrown away.
    lateResult({ kind: 'completed', output: { first: true } });
    expect(await crashed).toBe('discarded');
    expect((await stepsOf(t, runId))[0]?.output).toEqual({ second: true });
  });
});

describe('concurrency, delays, waits and timeouts (FR-73, FR-76, FR-77)', () => {
  it('keeps excess runs queued and starts them first in, first out as slots free up', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow(
        [
          {
            id: 'ok',
            type: 'approval',
            name: 'Duty manager',
            cfg: { title: 'Approve', role: 'approver', sla: 'PT15M' },
          },
          { id: 'a' },
        ],
        { concurrency: 2 },
      ),
    );
    const rec = scriptedHandlers();
    const deps = depsWith(rec.registry);
    const ids: RunId[] = [];
    for (const n of [1, 2, 3, 4]) {
      clock.advance(1_000);
      ids.push(...(await trigger(t, clock, queue, { reservationId: `AA-2600${n}` })));
    }
    await drain(queue, clock, deps);
    const status = async () => Promise.all(ids.map(async (id) => (await runOf(t, id)).status));
    expect(await status()).toEqual(['waiting', 'waiting', 'queued', 'queued']);
    expect((await runOf(t, ids[2] as RunId)).startedAt).toBeNull();

    // Test runs neither wait for nor take a slot.
    const [testRun] = await publishTest(t);
    await drain(queue, clock, deps);
    expect((await runOf(t, testRun as RunId)).status).toBe('waiting');
    expect(await status()).toEqual(['waiting', 'waiting', 'queued', 'queued']);

    // The second run finishes first: the oldest queued run (third) takes its slot.
    await resume(t, ids[1] as RunId, deps);
    await drain(queue, clock, deps);
    expect(await status()).toEqual(['waiting', 'completed', 'waiting', 'queued']);
    await resume(t, ids[0] as RunId, deps);
    await drain(queue, clock, deps);
    expect(await status()).toEqual(['completed', 'completed', 'waiting', 'waiting']);
    const started = await Promise.all(ids.map(async (id) => (await runOf(t, id)).startedAt));
    expect(started).toEqual([...started].sort());

    async function publishTest(tenant: Tenant) {
      const { publish, createFlowRouter } = await import('@weir/gateway');
      const result = await publish(
        tenant.ctx,
        {
          workspaceId: tenant.ws,
          name: 'guest.checkout.late_request',
          data: { reservationId: 'TEST-1' },
          source: { kind: 'human', id: tenant.userId, label: 'Sam Tester' },
          principal: { kind: 'session', userId: tenant.userId },
          test: true,
        },
        { clock, router: createFlowRouter({ queue }) },
      );
      return result.routed.runIds;
    }
  });

  it('parks at an approval and resumes through the port it is given', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow([
        {
          id: 'ok',
          type: 'approval',
          name: 'Finance',
          cfg: { title: 'Refund', role: 'approver', sla: 'PT1H' },
        },
        { id: 'pay' },
      ]),
    );
    const rec = scriptedHandlers();
    const deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps, { untilIdle: true, until: Date.parse('2026-12-05T10:05:00Z') });
    const run = await runOf(t, runId);
    expect(run.status).toBe('waiting');
    expect(run.waitFor).toMatchObject({ kind: 'approval', nodeId: 'ok' });
    const [step] = await stepsOf(t, runId);
    expect(step).toMatchObject({ status: 'waiting', type: 'approval' });
    // A stray advance does nothing while the run waits.
    expect(await advance(runId, deps)).toBe('inactive');

    const resumed = await withTenant(t.ctx, (tx) =>
      resumeWaitingStep(
        tx,
        t.ctx,
        { runId, stepId: step?.id as never, output: { decision: 'rejected' }, port: 'rejected' },
        deps,
      ),
    );
    expect(resumed).toBe(true);
    // The first decision wins.
    expect(
      await withTenant(t.ctx, (tx) =>
        resumeWaitingStep(
          tx,
          t.ctx,
          { runId, stepId: step?.id as never, output: {}, port: 'approved' },
          deps,
        ),
      ),
    ).toBe(false);
    await drain(queue, clock, deps);
    // No `rejected` branch: the run ends as rejected (prototype rule, Appendix A).
    expect((await runOf(t, runId)).status).toBe('rejected');
    expect(rec.calls).toEqual([]);
  });

  it('sleeps durably through a delay step and wakes at the stored time', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow([
        { id: 'wait', type: 'delay', name: 'Wait', cfg: { duration: 'PT15M' } },
        { id: 'a' },
      ]),
    );
    const rec = scriptedHandlers();
    const deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps);
    expect((await runOf(t, runId)).status).toBe('running');
    const [sleeping] = await stepsOf(t, runId);
    expect(sleeping).toMatchObject({ status: 'waiting', resumeAt: '2026-12-05T10:15:00.000Z' });
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)[0]?.startAfter).toBe(
      Date.parse('2026-12-05T10:15:00.000Z'),
    );
    // An early wake-up goes back to sleep.
    expect(await advance(runId, deps)).toBe('sleeping');
    await drain(queue, clock, deps, { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('completed');
    expect((await stepsOf(t, runId))[0]).toMatchObject({
      status: 'completed',
      output: { sleptUntil: '2026-12-05T10:15:00.000Z' },
    });
    expect(rec.calls.map((c) => c.nodeId)).toEqual(['a']);
  });

  it('fails a run that outlives its timeout, counting time spent asleep', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow(
        [{ id: 'wait', type: 'delay', name: 'Wait', cfg: { duration: 'P1D' } }, { id: 'a' }],
        {
          timeoutMinutes: 60,
        },
      ),
    );
    const rec = scriptedHandlers();
    const deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    const done = await drain(queue, clock, deps, { untilIdle: true, followTimeouts: true });

    expect(done.find((d) => d.queue === QUEUE_NAMES.runTimeout)?.result).toBe('timed_out');
    // The timeout deleted the delay's wake-up (D-114): no stale advance is left to fire.
    expect(done.at(-1)).toMatchObject({ queue: QUEUE_NAMES.runTimeout });
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)).toEqual([]);
    const run = await runOf(t, runId);
    expect(run).toMatchObject({ status: 'failed', error: 'Run timed out after 60 min' });
    expect(run.endedAt).toBe('2026-12-05T11:00:00.000Z');
    expect((await stepsOf(t, runId))[0]).toMatchObject({
      status: 'failed',
      error: 'Run timed out after 60 min',
    });
    expect((await ledgerOf(t, runId)).map((e) => e.type)).toEqual(['run.started', 'run.failed']);
    expect(rec.calls).toEqual([]);
  });

  it('adds agent usage to the run', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }]));
    const rec = scriptedHandlers({
      a: () => ({
        kind: 'completed',
        output: { decision: 'approve_free' },
        agent: {
          agentId: 'ag_01h455vb4pex5vsknk084sn02q',
          provider: 'anthropic',
          model: 'claude',
          temperature: 0.2,
          promptHash: 'e'.repeat(64),
          retrievedChunkIds: [],
          tokensIn: 900,
          tokensOut: 120,
          costMicroPence: 4_500,
        },
      }),
    });
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, depsWith(rec.registry), { untilIdle: true });
    expect(await runOf(t, runId)).toMatchObject({ tokens: 1020, costMicroPence: 4500 });
    expect((await ledgerOf(t, runId)).at(-1)?.payload).toMatchObject({
      tokens: 1020,
      costMicroPence: 4500,
    });
  });
});

describe('one queued run.advance per run: the earliest wake-up wins (D-104, D-114)', () => {
  const DAY = 86_400_000;

  it('restarts a run retried after it timed out asleep at once, not when the old delay ends', async () => {
    const t = await makeTenant();
    await publishFlow(
      t,
      linearFlow(
        [{ id: 'wait', type: 'delay', name: 'Wait', cfg: { duration: 'P3D' } }, { id: 'a' }],
        {
          timeoutMinutes: 60,
          retries: 0,
        },
      ),
    );
    const deps = depsWith(scriptedHandlers().registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps, {
      untilIdle: true,
      followTimeouts: true,
      until: Date.parse('2026-12-05T11:00:00.000Z'),
    });
    expect((await runOf(t, runId)).status).toBe('failed');
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)).toEqual([]);

    // What "Retry from failed step" (packages/core retryRun, FR-75) leaves behind.
    clock.advance(60_000);
    await withTenant(t.ctx, async (tx) => {
      await tx
        .update(steps)
        .set({
          status: 'retrying',
          firstAttempt: 2,
          resumeAt: clock.now().toISOString(),
          endedAt: null,
        })
        .where(and(eq(steps.runId, runId), eq(steps.nodeId, 'wait')));
      await tx
        .update(runs)
        .set({ status: 'queued', error: null, endedAt: null })
        .where(eq(runs.id, runId));
    });
    await queue.send(null, QUEUE_NAMES.runStart, { runId }, { singletonKey: runId });
    await drain(queue, clock, deps);

    // The retried delay starts again now: one queued wake-up, three days from the retry.
    const [wait] = await stepsOf(t, runId);
    expect(wait).toMatchObject({
      status: 'waiting',
      resumeAt: '2026-12-08T11:01:00.000Z',
    });
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId).map((j) => j.startAfter)).toEqual([
      Date.parse('2026-12-08T11:01:00.000Z'),
    ]);
  });

  it('moves on at once when a busy re-check queued a wake-up at the lease while the step ran', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }]));
    let deps: EngineDeps | undefined;
    const rec = scriptedHandlers({
      a: async () => {
        // A redelivered job sees the attempt in flight and queues a re-check at its lease.
        if (!deps) throw new Error('no deps');
        expect(await advance(runIdOf(), deps)).toBe('busy');
        expect(queue.pending(QUEUE_NAMES.runAdvance, runIdOf())[0]?.startAfter).toBeGreaterThan(
          clock.nowMs(),
        );
        return { kind: 'completed', output: {} };
      },
    });
    deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    const runIdOf = () => runId;
    await drain(queue, clock, deps);

    // moveOn's immediate advance won over the lease re-check: b ran without the clock moving.
    expect(rec.calls.map((c) => c.nodeId)).toEqual(['a', 'b']);
    expect((await runOf(t, runId)).status).toBe('completed');
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)).toEqual([]);
  });

  it('pulls a queued wake-up earlier for an earlier schedule and never pushes it later', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }]));
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    queue.jobs.splice(0); // only the jobs this test schedules
    const at = (ms: number) => new Date(clock.nowMs() + ms);
    const pending = () => queue.pending(QUEUE_NAMES.runAdvance, runId).map((j) => j.startAfter);
    await withTenant(t.ctx, async (tx) => {
      await scheduleAdvance(tx, runId, { queue }, at(3 * DAY));
      await scheduleAdvance(tx, runId, { queue }, at(DAY));
      expect(pending()).toEqual([clock.nowMs() + DAY]);
      await scheduleAdvance(tx, runId, { queue }, at(2 * DAY));
      expect(pending()).toEqual([clock.nowMs() + DAY]);
      await scheduleAdvance(tx, runId, { queue });
      expect(pending()).toEqual([clock.nowMs()]);
    });
  });

  it('deletes the queued wake-up when a run finishes', async () => {
    const t = await makeTenant();
    await publishFlow(t, linearFlow([{ id: 'a' }], { retries: 0 }));
    const rec = scriptedHandlers({ a: () => failing('Upstream 500', false) });
    const deps = depsWith(rec.registry);
    const [runId] = await trigger(t, clock, queue);
    if (!runId) throw new Error('no run');
    await drain(queue, clock, deps, { maxJobs: 2 }); // run.start, then past the trigger
    const job = queue.takeDue();
    expect(job?.queue).toBe(QUEUE_NAMES.runAdvance);
    // The run fails in this advance; a delayed wake-up queued meanwhile must not outlive it.
    await withTenant(t.ctx, (tx) => scheduleAdvance(tx, runId, { queue }, at3Days()));
    expect(await advance(runId, deps)).toBe('finished');
    expect((await runOf(t, runId)).status).toBe('failed');
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)).toEqual([]);
  });

  function at3Days(): Date {
    return new Date(clock.nowMs() + 3 * DAY);
  }
});

async function resume(t: Tenant, runId: RunId, deps: EngineDeps) {
  const [step] = await stepsOf(t, runId);
  const ok = await withTenant(t.ctx, (tx) =>
    resumeWaitingStep(
      tx,
      t.ctx,
      { runId, stepId: step?.id as never, output: { decision: 'approved' }, port: 'approved' },
      deps,
    ),
  );
  if (!ok) throw new Error('not resumed');
}
