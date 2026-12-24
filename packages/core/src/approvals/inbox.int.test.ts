// The approvals inbox queries against the real migrations and roles (FR-80, FR-81, FR-83, SEC-01,
// §2.1, D-32, D-98, D-135): the pending and decided tabs with their order, limit and counts, the
// detail card (recommendation, context, outcomes, decider, whether the reader may decide), and
// tenant isolation. Runs are parked the way the engine leaves them (as in decide.int.test.ts).

import {
  type ApprovalId,
  closeDatabase,
  configureDatabase,
  type JobQueue,
  newId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import {
  APPROVAL_COPY,
  blankFlowDraft,
  type FlowDraft,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { cancelRun } from '../runs/actions';
import { decideApproval } from './decide';
import { approvalDecideBlocked, countApprovals, getApproval, listApprovals } from './inbox';

const { approvals, agents, runs, steps } = schema;
const EVENT = 'guest.refund.requested';
const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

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

const quietQueue: JobQueue = {
  async send() {
    return '1';
  },
  async schedule() {
    return '1';
  },
  async cancelQueued() {
    return 0;
  },
};

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  tenant: TenantCtx;
}

function tenantOf(created: SignUpCreated): TenantCtx {
  return {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    // As the console's session does (identity/tenancy.ts userActor): decisions name the member.
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
}

const readerOf = (s: Setup, role = 'owner') => ({
  tenant: s.tenant,
  workspace: { id: s.ws },
  role,
});

async function setup(): Promise<Setup> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@inbox.example`,
      password: 'correct horse battery staple',
      organisationName: `Inbox ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  const actor = { tenant: tenantOf(result), role: 'owner' };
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
  await publishFlow(actor, result.workspaceId, flow.id, { expectedRevision: 1, note: 'First' });
  return { created: result, ws: result.workspaceId, tenant: actor.tenant };
}

interface ParkOptions {
  minutes: number;
  role?: 'approver' | 'admin' | 'owner';
  context?: Record<string, unknown>;
  recommendation?: Record<string, unknown> | null;
  requestedByAgent?: string | null;
  test?: boolean;
}

/** Starts a run and parks it at the approval step the way the engine does, `minutes` after T0. */
async function parked(s: Setup, options: ParkOptions): Promise<{ runId: RunId; id: ApprovalId }> {
  const when = at(options.minutes).toISOString();
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name: EVENT,
      data: { reservationId: 'AA-26001' },
      source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: s.created.userId },
      test: options.test ?? false,
    },
    { clock: { now: () => at(options.minutes) }, router: createFlowRouter({ queue: quietQueue }) },
  );
  const runId = result.routed.runIds[0] as RunId | undefined;
  if (!runId) throw new Error('no run');
  const stepId = newId('stp');
  const id = newId('apr');
  await withTenant(s.tenant, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run) throw new Error('run not found');
    await tx
      .update(runs)
      .set({
        status: 'waiting',
        cursor: 'ok',
        startedAt: when,
        waitFor: { kind: 'approval', nodeId: 'ok', stepId, since: when },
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
      startedAt: when,
    });
    await tx.insert(approvals).values({
      id,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      runId,
      stepId,
      flowId: run.flowId,
      nodeId: 'ok',
      stepName: 'Finance approval',
      title: `Refund ${options.minutes}`,
      role: options.role ?? 'approver',
      sla: 'PT4H',
      slaDueAt: at(options.minutes + 240).toISOString(),
      risk: 'high',
      requestedByAgent: (options.requestedByAgent ?? null) as never,
      recommendation: options.recommendation ?? null,
      context: options.context ?? { reservationId: 'AA-26001', guestName: 'Jane Smith' },
      correlationId: run.correlationId,
      createdAt: when,
    });
  });
  return { runId, id };
}

const decide = (s: Setup, id: string, decision: 'approved' | 'rejected', minutes: number) =>
  decideApproval(
    { tenant: s.tenant, role: 'owner' },
    s.ws,
    id,
    { decision, comment: decision === 'rejected' ? 'Outside the refund window.' : undefined },
    { queue: quietQueue, now: () => at(minutes) },
  );

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection.');
}

describe('listApprovals and countApprovals (FR-81)', () => {
  it('lists pending oldest first and decided by decision time, newest first, with counts', async () => {
    const s = await setup();
    const a = await parked(s, { minutes: 1 });
    const b = await parked(s, { minutes: 2, test: true });
    const c = await parked(s, { minutes: 3 });
    const d = await parked(s, { minutes: 4, context: { clientId: 'ACME', city: 'Leeds' } });
    await decide(s, c.id, 'rejected', 10);
    await decide(s, a.id, 'approved', 20);

    const pending = await listApprovals(readerOf(s, 'viewer'));
    expect(pending.map((item) => item.id)).toEqual([b.id, d.id]);
    expect(pending[0]).toMatchObject({
      title: 'Refund 2',
      status: 'pending',
      risk: 'high',
      sla: 'PT4H',
      flowName: 'Refund',
      runId: b.runId,
      test: true,
      subject: { who: 'Jane Smith', where: 'AA-26001' },
      decidedAt: null,
      decidedByName: null,
      decidedByPerson: false,
    });
    expect(pending[1]?.subject).toEqual({ who: 'ACME', where: 'Leeds' });

    const decided = await listApprovals(readerOf(s), { tab: 'decided' });
    expect(decided.map((item) => [item.id, item.status])).toEqual([
      [a.id, 'approved'],
      [c.id, 'rejected'],
    ]);
    expect(decided[0]).toMatchObject({
      decidedAt: at(20).toISOString(),
      decidedByName: 'Morgan West',
      decidedByPerson: true,
    });

    expect(await listApprovals(readerOf(s), { tab: 'pending', limit: 1 })).toHaveLength(1);
    expect(await countApprovals(readerOf(s, 'approver'))).toEqual({ pending: 2, decided: 2 });
  });

  it('puts withdrawn approvals in the decided tab', async () => {
    const s = await setup();
    const a = await parked(s, { minutes: 1 });
    await cancelRun({ tenant: s.tenant, role: 'owner' }, s.ws, a.runId, { queue: quietQueue });
    const [item] = await listApprovals(readerOf(s), { tab: 'decided' });
    expect(item).toMatchObject({ id: a.id, status: 'withdrawn', decidedByPerson: true });
    expect(await countApprovals(readerOf(s))).toEqual({ pending: 0, decided: 1 });
  });

  it('refuses bad requests and roles outside the matrix', async () => {
    const s = await setup();
    expect(
      await rejection(listApprovals(readerOf(s), { tab: 'all' as never, limit: 4 })),
    ).toBeInstanceOf(ValidationFailed);
    expect(await rejection(listApprovals(readerOf(s), { limit: 500 }))).toBeInstanceOf(
      ValidationFailed,
    );
    expect(await rejection(countApprovals(readerOf(s, 'nobody')))).toBeInstanceOf(Forbidden);
  });
});

describe('getApproval (FR-81 detail)', () => {
  it('shows the recommendation, requesting agent, context and both outcomes', async () => {
    const s = await setup();
    const agentId = newId('ag');
    await withTenant(s.tenant, (tx) =>
      tx.insert(agents).values({
        id: agentId,
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        name: 'Finance Assistant',
        purpose: 'Refunds',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        systemPrompt: 'You help with refunds.',
        temperature: 0,
        maxTokens: 1024,
        dailyBudgetPence: 500,
      }),
    );
    const { id, runId } = await parked(s, {
      minutes: 1,
      requestedByAgent: agentId,
      recommendation: {
        agentId,
        stepName: 'Assess refund',
        decision: 'refund_full',
        reason: 'Inside the 14-day window.',
      },
      context: {
        guestName: 'Jane Smith',
        reservationId: 'AA-26001',
        amount: 160,
        password: '[hidden]',
        conversationId: 'conv_1',
      },
    });
    const detail = await getApproval(readerOf(s, 'approver'), id);
    expect(detail).toMatchObject({
      id,
      runId,
      title: 'Refund 1',
      stepName: 'Finance approval',
      flowName: 'Refund',
      flowDeleted: false,
      role: 'approver',
      status: 'pending',
      recommendation: {
        agentId,
        agentName: 'Finance Assistant',
        stepName: 'Assess refund',
        decision: 'refund_full',
        reason: 'Inside the 14-day window.',
      },
      requestedBy: { agentId, agentName: 'Finance Assistant' },
      outcomes: { approved: 'Tell guest', rejected: null },
      comment: null,
      canDecide: true,
      decideBlocked: null,
    });
    expect(detail.context).toEqual([
      { label: 'Guest', value: 'Jane Smith' },
      { label: 'Reservation', value: 'AA-26001' },
      { label: 'Amount', value: 'GBP 160.00' },
      { label: 'Conversation ID', value: 'conv_1' },
    ]);

    // Decided: the decider and comment, and nobody may decide it any more.
    await decide(s, id, 'rejected', 5);
    const decided = await getApproval(readerOf(s), id);
    expect(decided).toMatchObject({
      status: 'rejected',
      decidedByName: 'Morgan West',
      comment: 'Outside the refund window.',
      canDecide: false,
      decideBlocked: null,
    });
  });

  it('offers the decision only to roles that may make it (SPEC §2.1, D-98)', async () => {
    const s = await setup();
    const { id } = await parked(s, { minutes: 1, role: 'admin' });
    const blocked = async (role: string) =>
      (await getApproval(readerOf(s, role), id)).decideBlocked;
    expect(await blocked('owner')).toBeNull();
    expect(await blocked('admin')).toBeNull();
    expect(await blocked('approver')).toBe(APPROVAL_COPY.roleRequired('admin'));
    expect(await blocked('builder')).toBe(APPROVAL_COPY.roleRequired('admin'));
    expect(await blocked('viewer')).toBe(APPROVAL_COPY.roleRequired('admin'));
    expect((await getApproval(readerOf(s, 'viewer'), id)).canDecide).toBe(false);
    expect(approvalDecideBlocked('approver', 'approver')).toBeNull();
    expect(approvalDecideBlocked('builder', 'approver')).toBe(
      APPROVAL_COPY.roleRequired('approver'),
    );
  });

  it('keeps tenants apart (SEC-01)', async () => {
    const a = await setup();
    const b = await setup();
    const { id } = await parked(a, { minutes: 1 });
    expect(await rejection(getApproval(readerOf(b), id))).toBeInstanceOf(NotFound);
    expect(await listApprovals(readerOf(b))).toEqual([]);
    expect(await countApprovals(readerOf(b))).toEqual({ pending: 0, decided: 0 });
    // Another organisation's workspace ID is not readable either.
    expect(
      await rejection(getApproval({ ...readerOf(b), workspace: { id: a.ws } }, id)),
    ).toBeInstanceOf(NotFound);
    expect(await rejection(getApproval(readerOf(a), 'apr_nope'))).toBeInstanceOf(NotFound);
  });
});
