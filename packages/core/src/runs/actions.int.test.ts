// Run actions against the real migrations and roles (FR-75, FR-76, SEC-01, D-95, D-104): cancel,
// retry from the failed step and replay on the latest version. The engine is not part of
// @weir/core, so the tests put runs into the states the engine leaves them in and check what
// each action hands back to it (statuses, steps, ledger, `run.start` jobs).

import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  jobQueue,
  newId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { verify } from '@weir/ledger';
import {
  blankFlowDraft,
  Conflict,
  type FlowDraft,
  Forbidden,
  NotFound,
  QUEUE_NAMES,
  RUN_COPY,
  signUpSchema,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FlowActor } from '../flows/access';
import { createFlow, deleteFlow, publishFlow, saveFlowDraft } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { cancelRun, cancelUnfinishedRuns, replayRun, retryRun } from './actions';
import { getRun } from './query';

const { runs, steps, ledgerEntries } = schema;
const EVENT = 'guest.checkout.late_request';
const NOW = new Date('2026-12-05T10:00:00.000Z');
const LATER = new Date('2026-12-05T10:05:00.000Z');

let pg: TestPostgres;
let counter = 0;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

interface Sent {
  queue: string;
  runId: string;
}

function recordingQueue(): JobQueue & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    async send(_tx, queue, data) {
      sent.push({ queue, runId: String(data.runId) });
      return String(sent.length);
    },
    async schedule(_tx, queue, data) {
      sent.push({ queue, runId: String(data.runId) });
      return String(sent.length);
    },
    async cancelQueued() {
      return 0;
    },
  };
}

async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@runs.example`,
      password: 'correct horse battery staple',
      organisationName: `Runs ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): FlowActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

function draft(stepName = 'Notify desk'): FlowDraft {
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  return {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'n2',
        type: 'emit',
        name: stepName,
        x: 400,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: { id: '{{ event.data.id }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  tenant: TenantCtx;
  flowId: string;
}

async function setup(): Promise<Setup> {
  const created = await signUp();
  const ws = created.workspaceId;
  const actor = actorOf(created);
  const flow = await createFlow(actor, ws, { name: 'Late checkout', draft: draft() });
  await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });
  return { created, ws, tenant: actor.tenant, flowId: flow.id };
}

async function startRun(s: Setup, test = false): Promise<RunId> {
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name: EVENT,
      data: { id: 'AA-26001' },
      source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: s.created.userId },
      test,
    },
    { clock: { now: () => NOW }, router: createFlowRouter({ queue: recordingQueue() }) },
  );
  const runId = result.routed.runIds[0];
  if (!runId) throw new Error('no run');
  return runId as RunId;
}

/** Puts a run where the engine leaves it: running at n2, or failed at n2 after `attempts`. */
async function engineState(
  s: Setup,
  runId: RunId,
  state: 'running' | 'waiting' | 'failed' | 'completed',
) {
  await withTenant(s.tenant, async (tx) => {
    await tx
      .update(runs)
      .set({
        status: state,
        cursor: 'n2',
        startedAt: NOW.toISOString(),
        ...(state === 'failed' || state === 'completed' ? { endedAt: NOW.toISOString() } : {}),
        ...(state === 'failed' ? { error: 'Notify desk: Upstream 500' } : {}),
      })
      .where(eq(runs.id, runId));
    await tx.insert(steps).values({
      id: newId('stp'),
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      runId,
      nodeId: 'n0',
      name: 'Earlier step',
      type: 'code',
      status: 'completed',
      output: { ok: true },
      port: 'out',
      startedAt: NOW.toISOString(),
      endedAt: NOW.toISOString(),
    });
    await tx.insert(steps).values({
      id: newId('stp'),
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      runId,
      nodeId: 'n2',
      name: 'Notify desk',
      type: 'emit',
      status: state === 'failed' ? 'failed' : state === 'completed' ? 'completed' : state,
      attempt: state === 'failed' ? 4 : 1,
      error: state === 'failed' ? 'Upstream 500' : null,
      leaseUntil: state === 'running' ? LATER.toISOString() : null,
      startedAt: NOW.toISOString(),
    });
  });
}

const runOf = async (s: Setup, runId: string) => {
  const [row] = await withTenant(s.tenant, (tx) =>
    tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId as RunId)),
  );
  if (!row) throw new Error('run not found');
  return row;
};

const stepsOf = (s: Setup, runId: string) =>
  withTenant(s.tenant, (tx) =>
    tx
      .select()
      .from(steps)
      .where(eq(steps.runId, runId as RunId))
      .orderBy(asc(steps.nodeId)),
  );

async function lastLedger(s: Setup) {
  const rows = await withTenant(s.tenant, (tx) =>
    tx
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, s.ws))
      .orderBy(asc(ledgerEntries.seq)),
  );
  return rows.at(-1);
}

/**
 * D-244: a run started by the parent's n2 step, as the gateway router inserts it (the parent link
 * is set once, at insert). `waits` says whether the parent waits for it.
 */
async function childOf(s: Setup, parentRunId: RunId, waits: boolean): Promise<RunId> {
  const parent = await runOf(s, parentRunId);
  const step = (await stepsOf(s, parentRunId)).find((st) => st.nodeId === 'n2');
  if (!step) throw new Error('no parent step');
  const id = newId('run');
  await withTenant(s.tenant, (tx) =>
    tx.insert(runs).values({
      id,
      orgId: parent.orgId,
      workspaceId: parent.workspaceId,
      flowId: parent.flowId,
      flowVersion: parent.flowVersion,
      snapshot: parent.snapshot,
      eventId: parent.eventId,
      correlationId: parent.correlationId,
      hop: parent.hop + 1,
      status: 'running',
      cursor: 'n2',
      startedAt: NOW.toISOString(),
      parentRunId,
      parentStepId: step.id,
      parentAttempt: 1,
      parentWaits: waits,
    }),
  );
  return id;
}

describe('runs started by a step (D-244, D-246)', () => {
  it('cancelling a parent cancels the children it waits for and leaves detached ones', async () => {
    const s = await setup();
    const parent = await startRun(s);
    await engineState(s, parent, 'waiting');
    const waited = await childOf(s, parent, true);
    const detached = await childOf(s, parent, false);
    const queue = recordingQueue();

    await cancelRun(actorOf(s.created, 'builder'), s.ws, parent, { now: () => LATER, queue });
    expect(await runOf(s, parent)).toMatchObject({ status: 'cancelled' });
    expect(await runOf(s, waited)).toMatchObject({
      status: 'cancelled',
      error: 'Cancelled by a person',
      endedAt: LATER.toISOString(),
    });
    expect(await runOf(s, detached)).toMatchObject({ status: 'running' });
    // A child cancelled with its parent does not wake it.
    expect(queue.sent.filter((j) => j.queue === QUEUE_NAMES.runAdvance)).toEqual([]);
    const cancelled = await withTenant(s.tenant, (tx) =>
      tx
        .select({ subject: ledgerEntries.subject })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'run.cancelled')),
    );
    expect(cancelled.map((e) => e.subject.id).sort()).toEqual([parent, waited].sort());
  });

  it('cancelling a child wakes the parent that waits for it; the run page links both ways', async () => {
    const s = await setup();
    const parent = await startRun(s);
    await engineState(s, parent, 'waiting');
    const waited = await childOf(s, parent, true);
    const queue = recordingQueue();

    await cancelRun(actorOf(s.created, 'builder'), s.ws, waited, { now: () => LATER, queue });
    expect(await runOf(s, parent)).toMatchObject({ status: 'waiting' });
    expect(queue.sent).toContainEqual({ queue: QUEUE_NAMES.runAdvance, runId: parent });

    const reader = { tenant: s.tenant, workspace: { id: s.ws }, role: 'viewer' };
    const page = await getRun(reader, parent);
    expect(page.parent).toBeNull();
    expect(page.children).toEqual([
      expect.objectContaining({
        runId: waited,
        flowName: 'Late checkout',
        status: 'cancelled',
        stepName: 'Notify desk',
        attempt: 1,
        item: null,
        waits: true,
      }),
    ]);
    const child = await getRun(reader, waited);
    expect(child.parent).toEqual({
      runId: parent,
      flowId: s.flowId,
      flowName: 'Late checkout',
      status: 'waiting',
      stepName: 'Notify desk',
      item: null,
      waits: true,
    });
    expect(child.children).toEqual([]);
  });
});

describe('cancelRun (FR-75)', () => {
  it('cancels a running run, fails its open step and frees the slot for the next queued run', async () => {
    const s = await setup();
    const running = await startRun(s);
    const waitingInQueue = await startRun(s);
    await engineState(s, running, 'running');
    const queue = recordingQueue();

    const result = await cancelRun(actorOf(s.created, 'builder'), s.ws, running, {
      now: () => LATER,
      queue,
    });
    expect(result).toEqual({ runId: running, status: 'cancelled' });
    expect(await runOf(s, running)).toMatchObject({
      status: 'cancelled',
      error: 'Cancelled by a person',
      endedAt: LATER.toISOString(),
    });
    const open = (await stepsOf(s, running)).find((st) => st.nodeId === 'n2');
    expect(open).toMatchObject({
      status: 'failed',
      error: 'Cancelled by a person',
      leaseUntil: null,
    });
    expect(open?.logs.at(-1)?.msg).toBe('Cancelled by a person');
    expect(queue.sent).toEqual([{ queue: 'run.start', runId: waitingInQueue }]);
    const entry = await lastLedger(s);
    expect(entry).toMatchObject({
      type: 'run.cancelled',
      summary: 'Late checkout cancelled in 5 min',
      actor: { kind: 'human', label: 'Morgan West' },
      subject: { kind: 'run', id: running },
    });
    // D-95: no person in the summary; the actor carries the label.
    expect(entry?.summary).not.toContain('Morgan');
  });

  it("deletes the run's queued run.advance, so a stale wake-up cannot outlive it (D-114)", async () => {
    const s = await setup();
    const running = await startRun(s);
    await engineState(s, running, 'running');
    // A delay step asleep for three days: its wake-up waits in pg-boss.
    const wake = new Date(Date.now() + 3 * 86_400_000);
    await withTenant(s.tenant, (tx) =>
      jobQueue.send(
        tx,
        'run.advance',
        { runId: running },
        { singletonKey: running, startAfter: wake },
      ),
    );
    const queuedAdvances = () =>
      withTenant(s.tenant, async (tx) => {
        const result = await tx.execute(
          sql`select count(*)::int as n from pgboss.job where name = 'run.advance'
              and singleton_key = ${running} and state < 'active'`,
        );
        return result.rows[0]?.n;
      });
    expect(await queuedAdvances()).toBe(1);

    await cancelRun(actorOf(s.created), s.ws, running, { now: () => LATER, queue: jobQueue });
    expect(await queuedAdvances()).toBe(0);
  });

  it('cancels a queued run without start or end times', async () => {
    const s = await setup();
    const queued = await startRun(s);
    await cancelRun(actorOf(s.created), s.ws, queued, {
      now: () => LATER,
      queue: recordingQueue(),
    });
    expect(await runOf(s, queued)).toMatchObject({
      status: 'cancelled',
      startedAt: null,
      endedAt: null,
    });
    expect((await lastLedger(s))?.summary).toBe('Late checkout cancelled');
  });

  it('refuses finished runs, viewers and approvers, and runs of other organisations', async () => {
    const s = await setup();
    const runId = await startRun(s);
    await engineState(s, runId, 'completed');
    await expect(cancelRun(actorOf(s.created), s.ws, runId)).rejects.toThrow(
      new Conflict(RUN_COPY.alreadyFinished),
    );
    await expect(cancelRun(actorOf(s.created, 'viewer'), s.ws, runId)).rejects.toBeInstanceOf(
      Forbidden,
    );
    await expect(cancelRun(actorOf(s.created, 'approver'), s.ws, runId)).rejects.toBeInstanceOf(
      Forbidden,
    );
    const other = await setup();
    await expect(cancelRun(actorOf(other.created), other.ws, runId)).rejects.toBeInstanceOf(
      NotFound,
    );
    await expect(cancelRun(actorOf(s.created), s.ws, 'run_nope')).rejects.toBeInstanceOf(NotFound);
  });
});

describe('retryRun (FR-75)', () => {
  it('queues a failed run again with earlier steps memoised and a fresh retry budget', async () => {
    const s = await setup();
    const runId = await startRun(s);
    await engineState(s, runId, 'failed');
    const queue = recordingQueue();

    const result = await retryRun(actorOf(s.created, 'admin'), s.ws, runId, {
      now: () => LATER,
      queue,
    });
    expect(result).toEqual({ runId, status: 'queued' });
    const run = await runOf(s, runId);
    expect(run).toMatchObject({ status: 'queued', error: null, endedAt: null, resumes: 1 });
    expect(run.startedAt).toBe(NOW.toISOString());
    const [earlier, failed] = await stepsOf(s, runId);
    expect(earlier).toMatchObject({ status: 'completed', memoised: true });
    expect(failed).toMatchObject({
      status: 'retrying',
      attempt: 4,
      firstAttempt: 5,
      resumeAt: LATER.toISOString(),
      endedAt: null,
    });
    expect(failed?.logs.at(-1)?.msg).toBe('Manual retry by a person; 1 earlier step memoised');
    expect(queue.sent).toEqual([{ queue: 'run.start', runId }]);
    expect(await lastLedger(s)).toMatchObject({
      type: 'run.resumed',
      summary: 'Late checkout resumed from Notify desk',
      payload: { memoised: 1, attempt: 5, manual: true },
    });
  });

  it('refuses runs that did not fail', async () => {
    const s = await setup();
    const runId = await startRun(s);
    await expect(retryRun(actorOf(s.created), s.ws, runId)).rejects.toThrow(
      new Conflict(RUN_COPY.retryNotFailed),
    );
    // Failed without a failed step at the cursor (a timed-out run waiting in the queue, say).
    await withTenant(s.tenant, (tx) =>
      tx.update(runs).set({ status: 'failed', cursor: 'n1' }).where(eq(runs.id, runId)),
    );
    await expect(retryRun(actorOf(s.created), s.ws, runId)).rejects.toThrow(
      new Conflict(RUN_COPY.retryNoFailedStep),
    );
  });
});

describe('replayRun (FR-75)', () => {
  it('starts a new queued run of the same event on the latest version', async () => {
    const s = await setup();
    const runId = await startRun(s);
    await engineState(s, runId, 'failed');
    const actor = actorOf(s.created);
    const flow = await saveFlowDraft(actor, s.ws, s.flowId, {
      expectedRevision: 1,
      draft: draft('Notify the duty manager'),
    });
    await publishFlow(actor, s.ws, s.flowId, {
      expectedRevision: flow.draftRevision,
      note: 'Second version',
    });
    const queue = recordingQueue();

    const result = await replayRun(actorOf(s.created, 'builder'), s.ws, runId, {
      now: () => LATER,
      queue,
    });
    expect(result.status).toBe('queued');
    expect(result.runId).not.toBe(runId);
    const original = await runOf(s, runId);
    const replay = await runOf(s, result.runId);
    expect(replay).toMatchObject({
      flowId: s.flowId,
      flowVersion: 2,
      status: 'queued',
      cursor: 'n1',
      eventId: original.eventId,
      correlationId: original.correlationId,
      hop: original.hop,
      test: false,
      replayOf: runId,
      idempotencyKey: null,
      startedAt: null,
    });
    expect(JSON.stringify(replay.snapshot)).toContain('Notify the duty manager');
    expect(original.status).toBe('failed');
    expect(queue.sent).toEqual([{ queue: 'run.start', runId: result.runId }]);
    expect(await lastLedger(s)).toMatchObject({
      type: 'run.replayed',
      summary: 'Late checkout replayed on v2',
      subject: { kind: 'run', id: result.runId },
      payload: { replayOf: runId, originalVersion: 1, version: 2 },
    });
    expect((await verify(s.tenant, s.ws)).ok).toBe(true);
  });

  it('refuses active runs and runs of deleted flows', async () => {
    const s = await setup();
    const runId = await startRun(s);
    await expect(replayRun(actorOf(s.created), s.ws, runId)).rejects.toThrow(
      new Conflict(RUN_COPY.replayActive),
    );
    await engineState(s, runId, 'completed');
    await deleteFlow(actorOf(s.created), s.ws, s.flowId, { confirmName: 'Late checkout' });
    await expect(replayRun(actorOf(s.created), s.ws, runId)).rejects.toThrow(
      new Conflict(RUN_COPY.replayDeleted),
    );
  });
});

describe('cancelUnfinishedRuns (ADR 0006, after a restore)', () => {
  it('cancels every unfinished run with the reason, and starts or wakes none', async () => {
    const s = await setup();
    const target = { orgId: s.tenant.orgId, workspaceId: s.ws };
    const done = await startRun(s);
    await engineState(s, done, 'completed');
    const parent = await startRun(s);
    await engineState(s, parent, 'waiting');
    const child = await childOf(s, parent, true);
    const queued = await startRun(s);
    const test = await startRun(s, true);
    const queue = recordingQueue();

    expect(await cancelUnfinishedRuns(target, { now: () => LATER, queue })).toBe(4);
    for (const id of [parent, child, queued, test]) {
      expect(await runOf(s, id)).toMatchObject({
        status: 'cancelled',
        error: 'Cancelled after a restore',
      });
    }
    expect(await runOf(s, done)).toMatchObject({ status: 'completed', error: null });
    const open = (await stepsOf(s, parent)).find((st) => st.nodeId === 'n2');
    expect(open).toMatchObject({ status: 'failed', error: 'Cancelled after a restore' });
    expect(open?.logs.at(-1)?.msg).toBe('Cancelled after a restore');
    expect(queue.sent).toEqual([]);

    const entries = await withTenant(s.tenant, (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.type, 'run.cancelled')),
    );
    expect(entries.map((e) => e.subject.id).sort()).toEqual([parent, child, queued, test].sort());
    for (const entry of entries) {
      expect(entry).toMatchObject({
        actor: { kind: 'system', label: 'Restore' },
        payload: { error: 'Cancelled after a restore' },
      });
    }

    // A second pass, after one that was cut off, finds nothing more to do.
    expect(await cancelUnfinishedRuns(target, { now: () => LATER, queue })).toBe(0);
  });
});
