// Approvals end to end (BUILD_PLAN T4.1, SPEC FR-73, FR-75, FR-80..84, §7.3 `approval.sla`; D-28,
// D-95, D-98, D-114, D-132) against the real infra/postgres image, roles and migrations, with a fake
// clock and the in-memory job queue: the approval step parks the run and creates the approval,
// decide() is atomic (two concurrent decisions, one wins), the reject path, role gating, the SLA
// breach, cancel and timeout withdrawing the approval, and tenant isolation.

import { cancelRun, decideApproval, getRun, listRunLedger } from '@weir/core';
import {
  type ApprovalId,
  closeDatabase,
  configureDatabase,
  newId,
  type RunId,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { Conflict, Forbidden, NotFound, QUEUE_NAMES, ValidationFailed } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { advance, resumeWaitingStep } from './advance';
import { approvalSlaDue, requestApproval } from './approvals';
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
import type { ApprovalNotice, EngineDeps, HandlerRegistry, RunContext } from './types';

const { approvals, events, ledgerEntries, runs } = schema;

let pg: TestPostgres;
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
let queue: FakeQueue;
const AGENT_ID = newId('ag');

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

/** Code steps complete with `{ node }`; the agent step recommends a decision with a reason. */
function registry(): HandlerRegistry & { calls: string[] } {
  const code = scriptedHandlers();
  const calls: string[] = [];
  return {
    calls,
    code: {
      run: async (node, run, deps) => {
        calls.push(node.id);
        return (
          code.registry.code?.run(node, run, deps) ?? {
            kind: 'failed',
            error: 'x',
            retryable: false,
          }
        );
      },
    },
    agent: {
      run: async () => ({
        kind: 'completed',
        output: { decision: 'refund_full', reason: 'Inside the 14-day refund window for Jane.' },
      }),
    },
  };
}

function depsOf(
  handlers: HandlerRegistry,
  extra: Partial<EngineDeps> = {},
): EngineDeps & { notices: { kind: string; notice: ApprovalNotice }[] } {
  const notices: { kind: string; notice: ApprovalNotice }[] = [];
  return {
    clock,
    random: () => 0.5,
    handlers,
    queue,
    approvalHooks: {
      requested: async (notice) => {
        notices.push({ kind: 'requested', notice });
      },
      slaBreached: async (notice) => {
        notices.push({ kind: 'slaBreached', notice });
      },
    },
    notices,
    ...extra,
  };
}

const assess: NodeSpec = {
  id: 'assess',
  type: 'agent',
  name: 'Assess against refund policy',
  cfg: {
    agentId: AGENT_ID,
    instruction: 'Decide the refund.',
    decisions: ['refund_full', 'refund_partial', 'decline'],
  },
};

const finance = (cfg: Record<string, unknown> = {}): NodeSpec => ({
  id: 'ok',
  type: 'approval',
  name: 'Finance approval',
  cfg: {
    title: 'Refund for {{ event.data.reservationId }}',
    role: 'approver',
    sla: 'PT4H',
    ...cfg,
  },
});

/** trigger -> assess -> ok (approved -> pay, rejected -> decline when `withReject`). */
async function refundFlow(t: Tenant, options: { withReject?: boolean; approval?: NodeSpec } = {}) {
  const approval = options.approval ?? finance();
  const edges = [
    { from: 'trigger', to: 'assess', port: 'out' },
    { from: 'assess', to: 'ok', port: 'out' },
    { from: 'ok', to: 'pay', port: 'approved' },
    ...(options.withReject ? [{ from: 'ok', to: 'decline', port: 'rejected' }] : []),
  ];
  const nodes: NodeSpec[] = [
    assess,
    approval,
    { id: 'pay', name: 'Issue refund' },
    ...(options.withReject ? [{ id: 'decline', name: 'Tell guest refund is declined' }] : []),
  ];
  await publishFlow(t, linearFlow(nodes, {}, edges), { name: 'Refund' });
}

/** Publishes the trigger and runs the flow until it parks at the approval. */
async function parked(
  t: Tenant,
  deps: EngineDeps,
): Promise<{ runId: RunId; approvalId: ApprovalId }> {
  const [runId] = await trigger(t, clock, queue, {
    reservationId: 'AA-26001',
    guestName: 'Jane Smith',
    password: 'hunter2',
    payment: { cardNumber: '4111111111111111', amount: 40 },
  });
  if (!runId) throw new Error('no run');
  await drain(queue, clock, deps);
  const rows = await approvalsOf(t, runId);
  const approvalId = rows[0]?.id;
  if (!approvalId) throw new Error('no approval');
  return { runId, approvalId };
}

async function approvalsOf(t: Tenant, runId: RunId) {
  return withTenant(t.ctx, (tx) =>
    tx.select().from(approvals).where(eq(approvals.runId, runId)).orderBy(asc(approvals.createdAt)),
  );
}

const approver = (t: Tenant, role = 'approver') => ({ tenant: t.ctx, role });

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection.');
}

describe('approval step (FR-73, FR-80)', () => {
  it('parks the run and creates the approval with recommendation, context and SLA', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const handlers = registry();
    const deps = depsOf(handlers);
    const { runId, approvalId } = await parked(t, deps);

    const run = await runOf(t, runId);
    expect(run.status).toBe('waiting');
    expect(run.waitFor).toMatchObject({ kind: 'approval', nodeId: 'ok' });
    const [, step] = await stepsOf(t, runId);
    expect(step).toMatchObject({ type: 'approval', status: 'waiting' });
    expect(step?.logs.at(-1)?.msg).toBe('Waiting for an approver in the approvals inbox');

    const [approval] = await approvalsOf(t, runId);
    expect(approval).toMatchObject({
      id: approvalId,
      stepId: step?.id,
      nodeId: 'ok',
      stepName: 'Finance approval',
      title: 'Refund for AA-26001',
      role: 'approver',
      sla: 'PT4H',
      slaDueAt: '2026-12-05T14:00:00.000Z',
      slaBreachedAt: null,
      // Not a contract trigger: the prototype's default.
      risk: 'medium',
      requestedByAgent: null,
      recommendation: {
        agentId: null,
        stepName: 'Assess against refund policy',
        decision: 'refund_full',
        reason: 'Inside the 14-day refund window for Jane.',
      },
      correlationId: run.correlationId,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      comment: null,
    });
    // The trigger data, with credentials hidden (golden rule 6).
    expect(approval?.context).toEqual({
      reservationId: 'AA-26001',
      guestName: 'Jane Smith',
      password: '[hidden]',
      payment: { cardNumber: '[hidden]', amount: 40 },
    });

    // approval.requested names the step and flow, never the title, a guest or the agent's reason.
    const entry = (await ledgerOfApproval(t, approvalId))[0];
    expect(entry).toMatchObject({
      type: 'approval.requested',
      summary: 'Finance approval requested (Refund)',
      actor: { kind: 'flow', label: 'Refund' },
    });
    const text = JSON.stringify(entry);
    for (const personal of ['Jane', 'AA-26001', 'hunter2', 'refund window']) {
      expect(text).not.toContain(personal);
    }
    expect(entry?.payload).toMatchObject({
      approvalId,
      runId,
      role: 'approver',
      slaDueAt: '2026-12-05T14:00:00.000Z',
      recommendation: { agentId: null, decision: 'refund_full' },
    });

    // The SLA job waits for the due time (D-114 scheduling, one per approval).
    const sla = queue.pending(QUEUE_NAMES.approvalSla);
    expect(sla).toHaveLength(1);
    expect(sla[0]).toMatchObject({ singletonKey: approvalId, data: { approvalId } });
    expect(sla[0]?.startAfter).toBe(Date.parse('2026-12-05T14:00:00.000Z'));
    expect(deps.notices.map((n) => [n.kind, n.notice.approvalId, n.notice.test])).toEqual([
      ['requested', approvalId, false],
    ]);

    // The run page shows the approval's title and its ledger card includes the approval.
    const reader = { tenant: t.ctx, workspace: { id: t.ws }, role: 'viewer' };
    const detail = await getRun(reader, runId);
    expect(detail.waiting).toMatchObject({
      kind: 'approval',
      approval: { id: approvalId, title: 'Refund for AA-26001', pastSla: false },
    });
    expect((await listRunLedger(reader, runId)).map((e) => e.type)).toContain('approval.requested');
  });

  it('keeps one pending approval when the run parks at the same step again', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const deps = depsOf(registry());
    const { runId, approvalId } = await parked(t, deps);
    // A stray resolution for another step is ignored: the run parks again.
    await withTenant(t.ctx, (tx) =>
      tx
        .update(runs)
        .set({
          status: 'running',
          waitFor: {
            kind: 'approval',
            nodeId: 'ok',
            resolution: { stepId: newId('stp'), port: 'approved', output: {} },
          },
        })
        .where(eq(runs.id, runId)),
    );
    expect(await advance(runId, deps)).toBe('parked');
    expect((await approvalsOf(t, runId)).map((a) => [a.id, a.status])).toEqual([
      [approvalId, 'pending'],
    ]);
    expect(queue.pending(QUEUE_NAMES.approvalSla)).toHaveLength(1);
  });
});

describe('decide() (FR-82, FR-84)', () => {
  it('lets exactly one of two concurrent decisions win and resumes the run once', async () => {
    const t = await makeTenant();
    await refundFlow(t, { withReject: true });
    const handlers = registry();
    const deps = depsOf(handlers);
    const { runId, approvalId } = await parked(t, deps);

    const results = await Promise.allSettled([
      decideApproval(
        approver(t),
        t.ws,
        approvalId,
        { decision: 'approved', comment: 'Fine.' },
        { queue, now: () => clock.now() },
      ),
      decideApproval(
        approver(t, 'admin'),
        t.ws,
        approvalId,
        { decision: 'rejected', comment: 'Outside policy.' },
        { queue, now: () => clock.now() },
      ),
    ]);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const error = (lost[0] as PromiseRejectedResult).reason;
    expect(error).toBeInstanceOf(Conflict);
    expect((error as Conflict).detail).toBe('This approval has already been decided.');
    const decision = (won[0] as PromiseFulfilledResult<{ status: string }>).value.status;

    // The run is handed to the engine at once, and follows the winning port.
    expect(queue.pending(QUEUE_NAMES.runAdvance, runId)[0]?.startAfter).toBe(clock.nowMs());
    expect(queue.pending(QUEUE_NAMES.approvalSla)).toEqual([]);
    await drain(queue, clock, deps, { untilIdle: true });
    const run = await runOf(t, runId);
    expect(run.status).toBe('completed');
    expect(run.waitFor).toBeNull();
    expect(handlers.calls).toEqual([decision === 'approved' ? 'pay' : 'decline']);

    const [approval] = await approvalsOf(t, runId);
    expect(approval).toMatchObject({ status: decision, decidedBy: t.userId });
    const types = (await ledgerOf(t, runId)).map((e) => e.type);
    expect(types.filter((type) => type === 'step.completed')).toHaveLength(3);
    const decisions = (await ledgerOfApproval(t, approvalId)).filter((e) =>
      ['approval.granted', 'approval.rejected'].includes(e.type),
    );
    expect(decisions).toHaveLength(1);

    // A late decision is refused, and changes nothing.
    expect(
      await rejection(
        decideApproval(approver(t), t.ws, approvalId, { decision: 'approved' }, { queue }),
      ),
    ).toBeInstanceOf(Conflict);
  });

  it('follows the rejected port with the comment in the step output, not the ledger', async () => {
    const t = await makeTenant();
    await refundFlow(t, { withReject: true });
    const handlers = registry();
    const deps = depsOf(handlers);
    const { runId, approvalId } = await parked(t, deps);

    // FR-82: rejecting needs a comment.
    const missing = await rejection(
      decideApproval(
        approver(t),
        t.ws,
        approvalId,
        { decision: 'rejected', comment: '  ' },
        { queue },
      ),
    );
    expect(missing).toBeInstanceOf(ValidationFailed);
    expect((missing as ValidationFailed).issues).toEqual([
      { path: 'comment', message: 'Add a comment to explain why you are rejecting.' },
    ]);

    clock.advance(60_000);
    const decided = await decideApproval(
      approver(t),
      t.ws,
      approvalId,
      { decision: 'rejected', comment: 'Jane stayed past the refund window.' },
      { queue, now: () => clock.now() },
    );
    expect(decided).toEqual({
      approvalId,
      runId,
      status: 'rejected',
      decidedAt: '2026-12-05T10:01:00.000Z',
    });
    await drain(queue, clock, deps, { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('completed');
    expect(handlers.calls).toEqual(['decline']);

    const okStep = (await stepsOf(t, runId)).find((s) => s.nodeId === 'ok');
    expect(okStep).toMatchObject({
      status: 'completed',
      port: 'rejected',
      output: {
        approvalId,
        decision: 'rejected',
        decidedBy: t.userId,
        decidedAt: '2026-12-05T10:01:00.000Z',
        comment: 'Jane stayed past the refund window.',
      },
    });
    expect(okStep?.logs.map((l) => l.msg).slice(-3)).toEqual([
      'Resumed',
      'Rejected in the approvals inbox',
      'Completed, checkpoint saved',
    ]);

    const entries = await ledgerOfApproval(t, approvalId);
    const rejected = entries.find((e) => e.type === 'approval.rejected');
    expect(rejected).toMatchObject({
      summary: 'Finance approval rejected (Refund)',
      actor: { kind: 'human', id: t.userId },
      payload: { decision: 'rejected', role: 'approver', pastSla: false, decidedBy: t.userId },
    });
    expect((rejected?.payload as { commentHash?: string } | undefined)?.commentHash).toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(JSON.stringify(rejected)).not.toContain('refund window');
  });

  it('ends the run rejected when the rejected port has no connection', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const handlers = registry();
    const deps = depsOf(handlers);
    const { runId, approvalId } = await parked(t, deps);
    await decideApproval(
      approver(t),
      t.ws,
      approvalId,
      { decision: 'rejected', comment: 'Declined.' },
      { queue },
    );
    await drain(queue, clock, deps, { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('rejected');
    expect(handlers.calls).toEqual([]);
  });

  it('resumes through the engine port in the same transaction when one is given', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const handlers = registry();
    const deps = depsOf(handlers);
    const { runId, approvalId } = await parked(t, deps);
    await decideApproval(
      approver(t),
      t.ws,
      approvalId,
      { decision: 'approved' },
      { queue, resume: (tx, tenant, input) => resumeWaitingStep(tx, tenant, input, deps) },
    );
    // The step completed inside decide(); the run already moved to the next node.
    const run = await runOf(t, runId);
    expect(run).toMatchObject({ status: 'running', cursor: 'pay' });
    await drain(queue, clock, deps, { untilIdle: true });
    expect((await runOf(t, runId)).status).toBe('completed');
    expect(handlers.calls).toEqual(['pay']);
  });

  it('requires the role the step names (D-98) and the approvals:decide permission', async () => {
    const t = await makeTenant();
    await refundFlow(t, { approval: finance({ role: 'admin' }) });
    const deps = depsOf(registry());
    const { approvalId } = await parked(t, deps);
    for (const role of ['viewer', 'builder']) {
      expect(
        await rejection(
          decideApproval(approver(t, role), t.ws, approvalId, { decision: 'approved' }, { queue }),
        ),
      ).toBeInstanceOf(Forbidden);
    }
    const tooLow = await rejection(
      decideApproval(
        approver(t, 'approver'),
        t.ws,
        approvalId,
        { decision: 'approved' },
        { queue },
      ),
    );
    expect(tooLow).toBeInstanceOf(Forbidden);
    expect((tooLow as Forbidden).detail).toBe('Only an admin or owner can decide this approval.');
    expect((await approvalRow(t, approvalId)).status).toBe('pending');
    await decideApproval(
      approver(t, 'owner'),
      t.ws,
      approvalId,
      { decision: 'approved' },
      { queue },
    );
    expect((await approvalRow(t, approvalId)).status).toBe('approved');
  });

  it('refuses a decision when the run no longer waits for it, and writes nothing', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const deps = depsOf(registry());
    const { runId, approvalId } = await parked(t, deps);
    // Something moved the run on without the approval (a writer that skipped the service).
    await withTenant(t.ctx, (tx) =>
      tx.update(runs).set({ status: 'running', waitFor: null }).where(eq(runs.id, runId)),
    );
    const error = await rejection(
      decideApproval(approver(t), t.ws, approvalId, { decision: 'approved' }, { queue }),
    );
    expect(error).toBeInstanceOf(Conflict);
    expect((error as Conflict).detail).toBe('This run is no longer waiting for this approval.');
    expect((await approvalRow(t, approvalId)).status).toBe('pending');
    expect((await ledgerOfApproval(t, approvalId)).map((e) => e.type)).toEqual([
      'approval.requested',
    ]);
  });
});

describe('SLA (FR-83, §7.3 approval.sla)', () => {
  it('marks a pending approval past SLA on the fake clock, writes the ledger and tells the hooks', async () => {
    const t = await makeTenant();
    await refundFlow(t, { approval: finance({ sla: 'PT15M' }) });
    const deps = depsOf(registry(), {});
    const { runId, approvalId } = await parked(t, deps);

    // A job that fires early sleeps again until the due time.
    expect(await approvalSlaDue(approvalId, deps)).toBe('not_due');
    expect(queue.pending(QUEUE_NAMES.approvalSla)).toHaveLength(1);

    // Nothing else is queued (the run timeout is only followed on request): the clock jumps to the SLA.
    const done = await drain(queue, clock, deps, { untilIdle: true });
    expect(done.map((d) => [d.queue, d.result])).toEqual([[QUEUE_NAMES.approvalSla, 'breached']]);
    expect(clock.now().toISOString()).toBe('2026-12-05T10:15:00.000Z');

    const approval = await approvalRow(t, approvalId);
    expect(approval).toMatchObject({
      status: 'pending',
      slaBreachedAt: '2026-12-05T10:15:00.000Z',
    });
    const entries = await ledgerOfApproval(t, approvalId);
    expect(entries.map((e) => [e.type, e.summary])).toEqual([
      ['approval.requested', 'Finance approval requested (Refund)'],
      ['approval.sla_breached', 'Finance approval past SLA (Refund)'],
    ]);
    expect(entries[1]?.payload).toMatchObject({
      approvalId,
      runId,
      sla: 'PT15M',
      slaDueAt: '2026-12-05T10:15:00.000Z',
    });
    expect(deps.notices.map((n) => n.kind)).toEqual(['requested', 'slaBreached']);
    expect(deps.notices[1]?.notice).toMatchObject({
      approvalId,
      runId,
      stepName: 'Finance approval',
      flowName: 'Refund',
      role: 'approver',
      test: false,
    });
    const okStep = (await stepsOf(t, runId)).find((s) => s.nodeId === 'ok');
    expect(okStep?.logs.at(-1)).toMatchObject({
      level: 'warn',
      msg: 'Past SLA: still waiting for a decision',
    });
    // No auto-decision (FR-83): the run still waits, and a repeat job does nothing.
    expect((await runOf(t, runId)).status).toBe('waiting');
    expect(await approvalSlaDue(approvalId, deps)).toBe('inactive');
    expect(await approvalSlaDue(newId('apr'), deps)).toBe('not_found');

    // A late decision still works and records that it came after the SLA.
    await decideApproval(
      approver(t),
      t.ws,
      approvalId,
      { decision: 'approved' },
      { queue, now: () => clock.now() },
    );
    const granted = (await ledgerOfApproval(t, approvalId)).find(
      (e) => e.type === 'approval.granted',
    );
    expect(granted?.payload).toMatchObject({ pastSla: true });
    const reader = { tenant: t.ctx, workspace: { id: t.ws }, role: 'viewer' };
    await drain(queue, clock, deps, { untilIdle: true });
    expect((await getRun(reader, runId)).status).toBe('completed');
  });

  it('ignores the SLA of a decided approval', async () => {
    const t = await makeTenant();
    await refundFlow(t, { approval: finance({ sla: 'PT15M' }) });
    const deps = depsOf(registry());
    const { approvalId } = await parked(t, deps);
    await decideApproval(approver(t), t.ws, approvalId, { decision: 'approved' }, { queue });
    clock.advance(16 * 60_000);
    expect(await approvalSlaDue(approvalId, deps)).toBe('inactive');
    expect((await approvalRow(t, approvalId)).slaBreachedAt).toBeNull();
  });
});

describe('withdrawal (FR-75, D-28)', () => {
  it('withdraws the pending approval when a person cancels the run', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const deps = depsOf(registry());
    const { runId, approvalId } = await parked(t, deps);
    clock.advance(5 * 60_000);
    await cancelRun(approver(t, 'builder'), t.ws, runId, { queue, now: () => clock.now() });

    expect(await approvalRow(t, approvalId)).toMatchObject({
      status: 'withdrawn',
      decidedBy: t.userId,
      decidedAt: '2026-12-05T10:05:00.000Z',
      comment: 'Run cancelled',
    });
    expect(queue.pending(QUEUE_NAMES.approvalSla)).toEqual([]);
    const types = (await workspaceLedger(t)).map((e) => e.type);
    // Withdrawn in the cancel's transaction, before run.cancelled.
    expect(types.slice(-2)).toEqual(['approval.withdrawn', 'run.cancelled']);
    const withdrawn = (await ledgerOfApproval(t, approvalId)).at(-1);
    expect(withdrawn).toMatchObject({
      summary: 'Finance approval withdrawn (Refund)',
      actor: { kind: 'human', id: t.userId },
      payload: { approvalId, runId, runStatus: 'cancelled' },
    });

    const error = await rejection(
      decideApproval(approver(t), t.ws, approvalId, { decision: 'approved' }, { queue }),
    );
    expect(error).toBeInstanceOf(Conflict);
    expect((error as Conflict).detail).toBe('This approval was withdrawn because its run stopped.');
  });

  it('withdraws the pending approval when the run times out while it waits', async () => {
    const t = await makeTenant();
    await refundFlow(t, { approval: finance({ sla: 'P1D' }) });
    const deps = depsOf(registry());
    const { runId, approvalId } = await parked(t, deps);
    // Waits and approvals count toward the run timeout (FR-77): 30 minutes by default.
    await drain(queue, clock, deps, {
      untilIdle: true,
      followTimeouts: true,
      until: Date.parse('2026-12-05T11:00:00Z'),
    });
    expect((await runOf(t, runId)).status).toBe('failed');
    expect(await approvalRow(t, approvalId)).toMatchObject({
      status: 'withdrawn',
      decidedBy: null,
      comment: 'Run failed',
    });
    const withdrawn = (await ledgerOfApproval(t, approvalId)).at(-1);
    expect(withdrawn).toMatchObject({
      type: 'approval.withdrawn',
      actor: { kind: 'flow', label: 'Refund' },
      payload: { runStatus: 'failed' },
    });
    expect(queue.pending(QUEUE_NAMES.approvalSla)).toEqual([]);
  });
});

describe('tenant isolation (SEC-01)', () => {
  it('never lets another tenant see or decide an approval', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await refundFlow(a);
    const deps = depsOf(registry());
    const { approvalId } = await parked(a, deps);

    // Another tenant's workspace is not in the actor's context.
    expect(
      await rejection(
        decideApproval(approver(b), a.ws, approvalId, { decision: 'approved' }, { queue }),
      ),
    ).toBeInstanceOf(NotFound);
    // In its own workspace, RLS hides the approval.
    expect(
      await rejection(
        decideApproval(approver(b), b.ws, approvalId, { decision: 'approved' }, { queue }),
      ),
    ).toBeInstanceOf(NotFound);
    expect(await withTenant(b.ctx, (tx) => tx.select().from(approvals))).toEqual([]);
    expect(
      await rejection(
        decideApproval(approver(a), a.ws, 'apr_not-an-id', { decision: 'approved' }, { queue }),
      ),
    ).toBeInstanceOf(NotFound);
    expect((await approvalRow(a, approvalId)).status).toBe('pending');
  });
});

async function approvalRow(t: Tenant, approvalId: ApprovalId) {
  const [row] = await withTenant(t.ctx, (tx) =>
    tx.select().from(approvals).where(eq(approvals.id, approvalId)),
  );
  if (!row) throw new Error('approval not found');
  return row;
}

async function workspaceLedger(t: Tenant) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select({ type: ledgerEntries.type, subject: ledgerEntries.subject })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, t.ws))
      .orderBy(asc(ledgerEntries.seq)),
  );
}

async function ledgerOfApproval(t: Tenant, approvalId: ApprovalId) {
  const rows = await withTenant(t.ctx, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        actor: ledgerEntries.actor,
        subject: ledgerEntries.subject,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.workspaceId, t.ws)))
      .orderBy(asc(ledgerEntries.seq)),
  );
  return rows.filter((r) => r.subject.kind === 'approval' && r.subject.id === approvalId);
}

describe('requesting an approval: edge cases (Phase 4 review)', () => {
  /** An agent-sourced event in the run's chain, stored as a fixture (blocked or test events). */
  async function agentEvent(
    t: Tenant,
    correlationId: string,
    agentId: string,
    options: { status?: 'accepted' | 'blocked'; test?: boolean; ts: string },
  ) {
    await withTenant(t.ctx, (tx) =>
      tx.insert(events).values({
        id: newId('evt'),
        orgId: t.orgId,
        workspaceId: t.ws,
        ts: options.ts,
        name: 'guest.refund.assessed',
        data: {},
        source: { kind: 'agent', id: agentId, label: 'Refund agent' },
        correlationId: correlationId as never,
        causationId: null,
        hop: 0,
        status: options.status ?? 'accepted',
        reason: options.status === 'blocked' ? 'Blocked for the test' : null,
        checks: [],
        test: options.test ?? false,
      }),
    );
  }

  it('names the requesting agent only from accepted events with the run’s test flag', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const deps = depsOf(registry());

    const [first] = await trigger(t, clock, queue, { reservationId: 'AA-26001' });
    if (!first) throw new Error('no run');
    const { correlationId } = await runOf(t, first);
    await agentEvent(t, correlationId, newId('ag'), {
      status: 'blocked',
      ts: '2026-12-05T09:59:00.000Z',
    });
    await agentEvent(t, correlationId, newId('ag'), { test: true, ts: '2026-12-05T09:59:30.000Z' });
    await drain(queue, clock, deps);
    expect((await approvalsOf(t, first))[0]?.requestedByAgent).toBeNull();

    const [second] = await trigger(t, clock, queue, { reservationId: 'AA-26002' });
    if (!second) throw new Error('no run');
    const other = await runOf(t, second);
    await agentEvent(t, other.correlationId, AGENT_ID, { ts: '2026-12-05T09:59:00.000Z' });
    await drain(queue, clock, deps);
    expect((await approvalsOf(t, second))[0]?.requestedByAgent).toBe(AGENT_ID);
  });

  it('stores an unreadable SLA as PT0S, due at once, instead of breaking the row check', async () => {
    const t = await makeTenant();
    await refundFlow(t);
    const deps = depsOf(registry());
    const { runId } = await parked(t, deps);
    // The pending approval is withdrawn, so requesting again creates a new one.
    await cancelRun({ tenant: t.ctx, role: 'builder' }, t.ws, runId, {
      queue,
      now: () => clock.now(),
    });
    const run = await runOf(t, runId);
    const [, step] = await stepsOf(t, runId);
    if (!step) throw new Error('no step');
    const context = {
      event: { contractId: null, data: {} },
      template: {},
    } as unknown as RunContext;
    for (const sla of ['', '4']) {
      const node = {
        id: 'ok',
        type: 'approval',
        name: 'Finance approval',
        cfg: { title: 'Refund', role: 'approver', sla },
      } as const;
      const id = await withTenant(t.ctx, (tx) =>
        requestApproval(
          tx,
          t.ctx,
          { ...run, flowName: 'Refund' },
          node as never,
          { id: step.id, name: step.name },
          context,
          deps,
        ),
      );
      expect(await approvalRow(t, id)).toMatchObject({
        sla: 'PT0S',
        slaDueAt: '2026-12-05T10:00:00.000Z',
      });
      await withTenant(t.ctx, (tx) =>
        tx
          .update(approvals)
          .set({ status: 'withdrawn', decidedAt: clock.now().toISOString() })
          .where(eq(approvals.id, id)),
      );
    }
  });

  it('an SLA job that fires early by our clock sleeps at least the floor', async () => {
    const t = await makeTenant();
    await refundFlow(t, { approval: finance({ sla: 'PT15M' }) });
    const deps = depsOf(registry());
    const { approvalId } = await parked(t, deps);
    await queue.cancelQueued(null, QUEUE_NAMES.approvalSla, approvalId);
    clock.set('2026-12-05T10:14:59.700Z');
    expect(await approvalSlaDue(approvalId, deps)).toBe('not_due');
    expect(queue.pending(QUEUE_NAMES.approvalSla).map((j) => j.startAfter)).toEqual([
      Date.parse('2026-12-05T10:14:59.700Z') + EARLY_JOB_FLOOR_MS,
    ]);
  });
});
