// decideApproval() and the cancel withdrawal against the real migrations and roles (FR-75,
// FR-82, FR-84, SEC-01, D-28, D-95, D-98, D-132). The engine is not part of @weir/core, so the
// tests park runs the way the engine leaves them and check what a decision hands back to it: the
// run back to `running` with the resolution on `wait_for`, an immediate `run.advance`, and the SLA
// job deleted. packages/engine/src/approvals.int.test.ts runs the whole loop with the engine.

import {
  type ApprovalId,
  closeDatabase,
  configureDatabase,
  createNotifier,
  type JobQueue,
  type NoticeContext,
  newId,
  type RunId,
  runMigrations,
  type StepId,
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
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { cancelRun } from '../runs/actions';
import { decideApproval } from './decide';

const { approvals, ledgerEntries, runs, steps } = schema;
const EVENT = 'guest.refund.requested';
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

interface Call {
  op: 'send' | 'schedule' | 'cancelQueued';
  queue: string;
  key: string | undefined;
  startAfter?: Date | undefined;
}

function recordingQueue(): JobQueue & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async send(_tx, queue, _data, options = {}) {
      calls.push({ op: 'send', queue, key: options.singletonKey });
      return String(calls.length);
    },
    async schedule(_tx, queue, _data, options) {
      calls.push({
        op: 'schedule',
        queue,
        key: options.singletonKey,
        startAfter: options.startAfter,
      });
      return String(calls.length);
    },
    async cancelQueued(_tx, queue, key) {
      calls.push({ op: 'cancelQueued', queue, key });
      return 1;
    },
  };
}

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  tenant: TenantCtx;
  flowId: string;
}

async function setup(): Promise<Setup> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@approvals.example`,
      password: 'correct horse battery staple',
      organisationName: `Approvals ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  const actor = actorOf(result);
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  const draft: FlowDraft = {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'ok',
        type: 'approval',
        name: 'Finance approval',
        x: 400,
        y: 180,
        cfg: { title: 'Refund needs Finance approval', role: 'approver', sla: 'PT4H' },
      },
      {
        id: 'pay',
        type: 'emit',
        name: 'Tell guest',
        x: 700,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: {} },
      },
    ],
    edges: [
      { id: 'n1-ok-out', from: 'n1', to: 'ok', port: 'out' },
      { id: 'ok-pay-approved', from: 'ok', to: 'pay', port: 'approved' },
    ],
  };
  const flow = await createFlow(actor, result.workspaceId, { name: 'Refund', draft });
  await publishFlow(actor, result.workspaceId, flow.id, {
    expectedRevision: 1,
    note: 'First version',
  });
  return { created: result, ws: result.workspaceId, tenant: actor.tenant, flowId: flow.id };
}

function actorOf(created: SignUpCreated, role = 'owner') {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
    } satisfies TenantCtx,
    role,
  };
}

interface Parked {
  runId: RunId;
  stepId: StepId;
  approvalId: ApprovalId;
}

/** Starts a run and parks it at the approval step the way the engine does. */
async function parked(
  s: Setup,
  role: 'approver' | 'admin' | 'owner' = 'approver',
  form: { details?: string; fields?: Record<string, unknown>[] } = {},
): Promise<Parked> {
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name: EVENT,
      data: { reservationId: 'AA-26001' },
      source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: s.created.userId },
    },
    { clock: { now: () => NOW }, router: createFlowRouter({ queue: recordingQueue() }) },
  );
  const runId = result.routed.runIds[0] as RunId | undefined;
  if (!runId) throw new Error('no run');
  const stepId = newId('stp');
  const approvalId = newId('apr');
  await withTenant(s.tenant, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run) throw new Error('run not found');
    await tx
      .update(runs)
      .set({
        status: 'waiting',
        cursor: 'ok',
        startedAt: NOW.toISOString(),
        waitFor: { kind: 'approval', nodeId: 'ok', stepId, since: NOW.toISOString() },
      })
      .where(eq(runs.id, runId));
    await tx.insert(steps).values({
      id: stepId,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      runId,
      nodeId: 'ok',
      name: 'Finance approval',
      type: 'approval',
      status: 'waiting',
      startedAt: NOW.toISOString(),
    });
    await tx.insert(approvals).values({
      id: approvalId,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      runId,
      stepId,
      flowId: run.flowId,
      nodeId: 'ok',
      stepName: 'Finance approval',
      title: 'Refund needs Finance approval',
      role,
      sla: 'PT4H',
      slaDueAt: '2026-12-05T14:00:00.000Z',
      risk: 'high',
      context: { reservationId: 'AA-26001' },
      correlationId: run.correlationId,
      ...(form.details ? { details: form.details } : {}),
      ...(form.fields ? { fields: form.fields } : {}),
    });
  });
  return { runId, stepId, approvalId };
}

async function rowOf(s: Setup, approvalId: ApprovalId) {
  const [row] = await withTenant(s.tenant, (tx) =>
    tx.select().from(approvals).where(eq(approvals.id, approvalId)),
  );
  if (!row) throw new Error('approval not found');
  return row;
}

async function runOf(s: Setup, runId: RunId) {
  const [row] = await withTenant(s.tenant, (tx) =>
    tx.select().from(runs).where(eq(runs.id, runId)),
  );
  if (!row) throw new Error('run not found');
  return row;
}

async function ledger(s: Setup) {
  return withTenant(s.tenant, (tx) =>
    tx
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, s.ws))
      .orderBy(asc(ledgerEntries.seq)),
  );
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection.');
}

describe('decideApproval (FR-82, FR-84)', () => {
  it('records the decision and hands it to the engine through the run', async () => {
    const s = await setup();
    const { runId, stepId, approvalId } = await parked(s);
    const queue = recordingQueue();
    const result = await decideApproval(
      actorOf(s.created, 'approver'),
      s.ws,
      approvalId,
      { decision: 'approved', comment: 'Fine, go ahead.' },
      { queue, now: () => LATER },
    );
    expect(result).toEqual({
      approvalId,
      runId,
      status: 'approved',
      decidedAt: LATER.toISOString(),
    });
    expect(await rowOf(s, approvalId)).toMatchObject({
      status: 'approved',
      decidedBy: s.created.userId,
      decidedAt: LATER.toISOString(),
      comment: 'Fine, go ahead.',
    });
    const run = await runOf(s, runId);
    expect(run.status).toBe('running');
    expect(run.waitFor).toEqual({
      kind: 'approval',
      nodeId: 'ok',
      stepId,
      since: NOW.toISOString(),
      resolution: {
        stepId,
        port: 'approved',
        output: {
          approvalId,
          decision: 'approved',
          decidedBy: s.created.userId,
          decidedAt: LATER.toISOString(),
          comment: 'Fine, go ahead.',
        },
        logs: [{ level: 'info', msg: 'Approved in the approvals inbox' }],
      },
    });
    // The run is woken at once (D-114) and the SLA no longer matters.
    expect(queue.calls).toEqual([
      { op: 'schedule', queue: QUEUE_NAMES.runAdvance, key: runId, startAfter: undefined },
      { op: 'cancelQueued', queue: QUEUE_NAMES.approvalSla, key: approvalId },
    ]);
    const entry = (await ledger(s)).at(-1);
    expect(entry).toMatchObject({
      type: 'approval.granted',
      summary: 'Finance approval approved (Refund)',
      actor: { kind: 'human', id: s.created.userId },
      subject: { kind: 'approval', id: approvalId },
      payload: { approvalId, runId, decision: 'approved', pastSla: false },
    });
    expect(JSON.stringify(entry)).not.toContain('go ahead');
    expect(JSON.stringify(entry?.summary)).not.toContain('Morgan');
    expect((await verify(s.tenant, s.ws)).ok).toBe(true);
  });

  it('tells channels outside Weir the outcome, and only after the decision holds (D-219)', async () => {
    const s = await setup();
    const { approvalId } = await parked(s);
    const heard: NoticeContext['content'][] = [];
    const notifier = createNotifier([
      {
        name: 'capture',
        async deliver(_tx, _tenant, _raised, context) {
          heard.push(context.content);
        },
      },
    ]);
    await decideApproval(
      actorOf(s.created, 'approver'),
      s.ws,
      approvalId,
      { decision: 'rejected', comment: 'Over the limit.' },
      { queue: recordingQueue(), now: () => LATER, notifier },
    );
    expect(heard).toEqual([
      expect.objectContaining({
        kind: 'approval_decided',
        title: 'Rejected: Refund needs Finance approval',
        body: 'Refund · by Morgan West',
        href: `approvals?approval=${approvalId}`,
      }),
    ]);
    // The comment stays in Weir.
    expect(JSON.stringify(heard)).not.toContain('Over the limit');
    // A decision that fails (already decided) tells nobody.
    await rejection(
      decideApproval(
        actorOf(s.created, 'approver'),
        s.ws,
        approvalId,
        { decision: 'approved' },
        { queue: recordingQueue(), now: () => LATER, notifier },
      ),
    );
    expect(heard).toHaveLength(1);
  });

  it('lets one of two concurrent decisions win; the other gets "already decided"', async () => {
    const s = await setup();
    const { approvalId } = await parked(s);
    const results = await Promise.allSettled(
      (['approved', 'rejected'] as const).map((decision) =>
        decideApproval(
          actorOf(s.created, 'admin'),
          s.ws,
          approvalId,
          { decision, comment: 'Recorded.' },
          { queue: recordingQueue(), now: () => LATER },
        ),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(Conflict);
    expect(lost.reason.detail).toBe('This approval has already been decided.');
    const types = (await ledger(s)).map((e) => e.type);
    expect(types.filter((t) => t === 'approval.granted' || t === 'approval.rejected')).toHaveLength(
      1,
    );
  });

  it('checks the role the step names, the permission and the reject comment', async () => {
    const s = await setup();
    const { approvalId } = await parked(s, 'owner');
    const queue = recordingQueue();
    for (const role of ['viewer', 'builder', 'approver', 'admin']) {
      expect(
        await rejection(
          decideApproval(
            actorOf(s.created, role),
            s.ws,
            approvalId,
            { decision: 'approved' },
            { queue },
          ),
        ),
      ).toBeInstanceOf(Forbidden);
    }
    expect(
      await rejection(
        decideApproval(actorOf(s.created), s.ws, approvalId, { decision: 'rejected' }, { queue }),
      ),
    ).toBeInstanceOf(ValidationFailed);
    expect((await rowOf(s, approvalId)).status).toBe('pending');
    await decideApproval(
      actorOf(s.created, 'owner'),
      s.ws,
      approvalId,
      { decision: 'rejected', comment: 'Outside policy.' },
      { queue },
    );
    expect((await rowOf(s, approvalId)).status).toBe('rejected');
  });

  it('hides approvals of other tenants', async () => {
    const a = await setup();
    const b = await setup();
    const { approvalId } = await parked(a);
    const queue = recordingQueue();
    for (const ws of [a.ws, b.ws]) {
      expect(
        await rejection(
          decideApproval(actorOf(b.created), ws, approvalId, { decision: 'approved' }, { queue }),
        ),
      ).toBeInstanceOf(NotFound);
    }
    expect(await withTenant(b.tenant, (tx) => tx.select().from(approvals))).toEqual([]);
    expect((await rowOf(a, approvalId)).status).toBe('pending');
  });
});

describe('approval details and editable fields (D-314)', () => {
  const FIELDS = [
    { key: 'amount', label: 'Amount', type: 'number', value: 40, required: true, min: 0, max: 120 },
    {
      key: 'guestEmail',
      label: 'Email to the guest',
      type: 'longtext',
      value: 'Dear Morgan, we will refund £40.',
      required: true,
    },
  ];
  const DETAILS = 'Booking 20270115-00042 · Harbour House 21 · paid £120';

  it('stores the approved values, hands them to the run and records only the changed keys', async () => {
    const s = await setup();
    const { runId, approvalId } = await parked(s, 'approver', { details: DETAILS, fields: FIELDS });
    await decideApproval(
      actorOf(s.created, 'approver'),
      s.ws,
      approvalId,
      { decision: 'approved', values: { amount: '35' } },
      { queue: recordingQueue(), now: () => LATER },
    );
    const row = await rowOf(s, approvalId);
    expect(row.values).toEqual({ amount: 35, guestEmail: 'Dear Morgan, we will refund £40.' });
    expect(row.details).toBe(DETAILS);
    const run = await runOf(s, runId);
    expect((run.waitFor as { resolution?: { output?: unknown } }).resolution?.output).toMatchObject(
      {
        decision: 'approved',
        values: { amount: 35, guestEmail: 'Dear Morgan, we will refund £40.' },
        edited: ['amount'],
      },
    );
    const granted = (await ledger(s)).find((e) => e.type === 'approval.granted');
    expect(granted?.payload).toMatchObject({ editedKeys: ['amount'] });
    // Never the values (D-95).
    expect(JSON.stringify(granted)).not.toMatch(/Dear Morgan/);
    await verify(s.tenant, s.ws);
  });

  it('refuses values that break the field rules and leaves the approval pending', async () => {
    const s = await setup();
    const { approvalId } = await parked(s, 'approver', { fields: FIELDS });
    const error = await rejection(
      decideApproval(
        actorOf(s.created, 'approver'),
        s.ws,
        approvalId,
        { decision: 'approved', values: { amount: '500', guestEmail: ' ', extra: 'x' } },
        { queue: recordingQueue(), now: () => LATER },
      ),
    );
    expect(error).toBeInstanceOf(ValidationFailed);
    expect((error as ValidationFailed).issues).toEqual([
      { path: 'values.extra', message: 'extra is not a field of this approval.' },
      { path: 'values.amount', message: 'Amount must be at most 120.' },
      { path: 'values.guestEmail', message: 'Fill in Email to the guest.' },
    ]);
    expect((await rowOf(s, approvalId)).status).toBe('pending');
  });

  it('keeps the prefilled values for a rejection and stores none', async () => {
    const s = await setup();
    const { runId, approvalId } = await parked(s, 'approver', { fields: FIELDS });
    await decideApproval(
      actorOf(s.created, 'approver'),
      s.ws,
      approvalId,
      { decision: 'rejected', comment: 'Not this time.', values: { amount: 'nonsense' } },
      { queue: recordingQueue(), now: () => LATER },
    );
    expect((await rowOf(s, approvalId)).values).toBeNull();
    const run = await runOf(s, runId);
    expect((run.waitFor as { resolution?: { output?: unknown } }).resolution?.output).toMatchObject(
      {
        decision: 'rejected',
        values: { amount: 40, guestEmail: 'Dear Morgan, we will refund £40.' },
        edited: [],
      },
    );
    const rejected = (await ledger(s)).find((e) => e.type === 'approval.rejected');
    expect(rejected?.payload).toMatchObject({ editedKeys: [] });
  });

  it('never changes decided values, and scrubs details and values for an erasure', async () => {
    const s = await setup();
    const { approvalId } = await parked(s, 'approver', { details: DETAILS, fields: FIELDS });
    await decideApproval(
      actorOf(s.created, 'approver'),
      s.ws,
      approvalId,
      { decision: 'approved' },
      { queue: recordingQueue(), now: () => LATER },
    );
    // The database's own message (drizzle wraps it as the cause).
    const why = async (work: Promise<unknown>) => {
      const error = (await rejection(work)) as Error & { cause?: Error };
      return String(error.cause?.message ?? error.message);
    };
    expect(
      await why(
        withTenant(s.tenant, (tx) =>
          tx
            .update(approvals)
            .set({ values: { amount: 1 } })
            .where(eq(approvals.id, approvalId)),
        ),
      ),
    ).toMatch(/already decided/);
    // details and fields are fixed once inserted (no UPDATE grant).
    expect(
      await why(
        withTenant(s.tenant, (tx) =>
          tx.update(approvals).set({ details: 'changed' }).where(eq(approvals.id, approvalId)),
        ),
      ),
    ).toMatch(/permission denied/);

    const empty = sql`'{}'::text[]`;
    await withTenant(s.tenant, (tx) =>
      tx.execute(
        sql`SELECT dsar_scrub(${s.ws}, ${empty}, ${empty}, ${empty}, ${empty}, ${empty},
          ARRAY[${approvalId}]::text[], ARRAY['guestName']::text[], ARRAY['Morgan']::text[])`,
      ),
    );
    const row = await rowOf(s, approvalId);
    expect(row.details).toBe('[redacted]');
    expect(row.values).toEqual({ amount: '[redacted]', guestEmail: '[redacted]' });
    expect(row.fields).toEqual([
      { ...FIELDS[0], value: '[redacted]' },
      { ...FIELDS[1], value: '[redacted]' },
    ]);
  });

  it('hides the details, fields and values of other tenants (SEC-01)', async () => {
    const a = await setup();
    const b = await setup();
    const { approvalId } = await parked(a, 'approver', { details: DETAILS, fields: FIELDS });
    const seen = await withTenant(b.tenant, (tx) =>
      tx
        .select({ details: approvals.details, fields: approvals.fields })
        .from(approvals)
        .where(eq(approvals.id, approvalId)),
    );
    expect(seen).toEqual([]);
    const error = await rejection(
      decideApproval(actorOf(b.created, 'approver'), a.ws, approvalId, {
        decision: 'approved',
        values: { amount: 1 },
      }),
    );
    expect(error).toBeInstanceOf(NotFound);
    expect((await rowOf(a, approvalId)).status).toBe('pending');
  });
});

describe('cancelRun withdraws the pending approval (FR-75, D-28)', () => {
  it('withdraws it with the person and "Run cancelled", before run.cancelled', async () => {
    const s = await setup();
    const { runId, approvalId } = await parked(s);
    const queue = recordingQueue();
    await cancelRun(actorOf(s.created, 'builder'), s.ws, runId, { queue, now: () => LATER });
    expect(await rowOf(s, approvalId)).toMatchObject({
      status: 'withdrawn',
      decidedBy: s.created.userId,
      decidedAt: LATER.toISOString(),
      comment: 'Run cancelled',
    });
    expect(queue.calls).toContainEqual({
      op: 'cancelQueued',
      queue: QUEUE_NAMES.approvalSla,
      key: approvalId,
    });
    const entries = await ledger(s);
    expect(entries.slice(-2).map((e) => [e.type, e.summary])).toEqual([
      ['approval.withdrawn', 'Finance approval withdrawn (Refund)'],
      ['run.cancelled', expect.stringContaining('Refund cancelled')],
    ]);
    const error = await rejection(
      decideApproval(actorOf(s.created), s.ws, approvalId, { decision: 'approved' }, { queue }),
    );
    expect(error).toBeInstanceOf(Conflict);
    expect((error as Conflict).detail).toBe('This approval was withdrawn because its run stopped.');
  });
});
