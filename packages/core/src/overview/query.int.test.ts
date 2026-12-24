// Overview reads against the real migrations and roles (T6.4, FR-05, D-69, D-146): traffic KPIs and
// per-minute buckets, guardrail interventions, active runs and the one-hour success rate, recent
// runs, agent activity, pending approvals, the onboarding checklist and tenant isolation.

import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { blankFlowDraft, type FlowDraft, Forbidden, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedSampleAgents } from '../agents/sample-agents';
import { seedSampleContracts } from '../contracts/sample-contracts';
import type { FlowActor } from '../flows/access';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { RunsReader } from '../runs/query';
import {
  getOverviewApprovals,
  getOverviewOnboarding,
  getOverviewTraffic,
  getOverviewWork,
  OVERVIEW_BUCKETS,
} from './query';

const EVENT = 'guest.checkout.late_request';
// 10:30:20 UTC: the last bucket is 10:30, the first 09:31.
const NOW = Date.parse('2026-12-05T10:30:20.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);
const clockAt = (date: Date) => ({ now: () => date });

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

const silentQueue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  tenant: TenantCtx;
  reader: RunsReader;
}

async function setup(): Promise<Setup> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@overview.example`,
      password: 'correct horse battery staple',
      organisationName: `Overview ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  };
  return {
    created,
    ws: created.workspaceId,
    tenant,
    reader: { tenant, workspace: { id: created.workspaceId }, role: 'viewer' },
  };
}

function lateDraft(): FlowDraft {
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  return {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'n2',
        type: 'emit',
        name: 'Notify desk',
        x: 400,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: { id: '{{ event.data.id }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

async function send(s: Setup, at: Date, options: { name?: string; key?: string } = {}) {
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name: options.name ?? EVENT,
      data: { id: `AA-${Math.round(at.getTime() / 1000)}` },
      source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: s.created.userId },
      ...(options.key ? { idempotencyKey: options.key } : {}),
    },
    { clock: clockAt(at), router: createFlowRouter({ queue: silentQueue }) },
  );
  return { event: result.event, runIds: result.routed.runIds as RunId[] };
}

async function setRun(s: Setup, runId: RunId, values: Partial<typeof schema.runs.$inferInsert>) {
  await withTenant(s.tenant, (tx) =>
    tx.update(schema.runs).set(values).where(eq(schema.runs.id, runId)),
  );
}

describe('Overview (FR-05)', () => {
  it('counts traffic by minute, the 15-minute windows and the latest interventions', async () => {
    const s = await setup();
    await send(s, ago(1));
    await send(s, ago(5), { name: 'pms.booking.created', key: 'dup' });
    const blocked = await send(s, ago(4), { name: 'pms.booking.created', key: 'dup' });
    await send(s, ago(20));
    await send(s, ago(25));
    await send(s, ago(90)); // outside every window

    const traffic = await getOverviewTraffic(s.reader, { now: () => new Date(NOW) });
    expect(blocked.event.status).toBe('blocked');
    expect(traffic.last15).toBe(3);
    expect(traffic.previous15).toBe(2);
    expect(traffic.buckets).toHaveLength(OVERVIEW_BUCKETS);
    expect(traffic.buckets[0]?.at).toBe('2026-12-05T09:31:00.000Z');
    expect(traffic.buckets.at(-1)?.at).toBe('2026-12-05T10:30:00.000Z');
    const at = (iso: string) => traffic.buckets.find((b) => b.at === iso);
    expect(at('2026-12-05T10:29:00.000Z')).toMatchObject({ accepted: 1, blocked: 0 });
    expect(at('2026-12-05T10:26:00.000Z')).toMatchObject({ accepted: 0, blocked: 1 });
    expect(at('2026-12-05T10:25:00.000Z')).toMatchObject({ accepted: 1, blocked: 0 });
    expect(traffic.buckets.reduce((n, b) => n + b.accepted + b.blocked, 0)).toBe(5);
    expect(traffic.interventions).toEqual([
      expect.objectContaining({ id: blocked.event.id, name: 'pms.booking.created' }),
    ]);
    expect(traffic.interventions[0]?.reason).not.toBe('');
  });

  it('counts active runs, the hourly success rate (D-69), recent runs, agents and approvals', async () => {
    const s = await setup();
    const owner: FlowActor = { tenant: s.tenant, role: 'owner' };
    const flow = await createFlow(owner, s.ws, { name: 'Late checkout', draft: lateDraft() });
    await publishFlow(owner, s.ws, flow.id, { expectedRevision: 1, note: 'First version' });
    const ids: RunId[] = [];
    for (let i = 0; i < 7; i += 1) {
      const sent = await send(s, ago(10 + i));
      const runId = sent.runIds[0];
      if (!runId) throw new Error('no run');
      ids.push(runId);
    }
    const ended = (minutes: number) => ({
      startedAt: ago(minutes + 1).toISOString(),
      endedAt: ago(minutes).toISOString(),
    });
    await setRun(s, ids[0] as RunId, { status: 'running', startedAt: ago(9).toISOString() });
    await setRun(s, ids[1] as RunId, { status: 'waiting', startedAt: ago(9).toISOString() });
    await setRun(s, ids[2] as RunId, { status: 'completed', ...ended(5) });
    await setRun(s, ids[3] as RunId, { status: 'rejected', ...ended(5) });
    await setRun(s, ids[4] as RunId, { status: 'failed', ...ended(5) });
    await setRun(s, ids[5] as RunId, { status: 'cancelled', ...ended(5) }); // excluded (D-69)
    await setRun(s, ids[6] as RunId, { status: 'completed', ...ended(70) }); // before the hour

    const contracts = await seedSampleContracts(owner, s.ws, 'arvel');
    await seedSampleAgents(owner, s.ws, 'arvel', contracts);

    const work = await getOverviewWork(s.reader, { now: () => new Date(NOW) });
    expect(work.activeRuns).toBe(2);
    expect(work.waitingRuns).toBe(1);
    expect(work.finished).toBe(3);
    expect(work.succeeded).toBe(2);
    expect(work.recentRuns.map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(work.agents.length).toBeGreaterThan(0);
    expect(work.agents.map((a) => a.name)).toEqual([...work.agents.map((a) => a.name)].sort());
    for (const agent of work.agents) {
      expect(agent).toMatchObject({ turns: 0, steps: 0, spendTodayMicroPence: 0 });
      expect(agent.dailyBudgetPence).toBeGreaterThan(0);
    }
    expect(await getOverviewApprovals(s.reader)).toEqual({ pending: 0, oldestAt: null });
  });

  it('computes the onboarding checklist from real data', async () => {
    const s = await setup();
    const empty = await getOverviewOnboarding(s.reader);
    expect(empty).toEqual({
      empty: true,
      done: {
        provider: false,
        agent: false,
        contract: false,
        flow: false,
        event: false,
        team: false,
      },
    });
    const owner: FlowActor = { tenant: s.tenant, role: 'owner' };
    const flow = await createFlow(owner, s.ws, { name: 'Late checkout', draft: lateDraft() });
    expect((await getOverviewOnboarding(s.reader)).empty).toBe(false);
    await publishFlow(owner, s.ws, flow.id, { expectedRevision: 1, note: 'First version' });
    await seedSampleContracts(owner, s.ws, 'arvel');
    await send(s, ago(1));
    const after = await getOverviewOnboarding(s.reader);
    expect(after.done).toMatchObject({ contract: true, flow: true, event: true, agent: false });
  });

  it('stays inside the tenant and needs a member role', async () => {
    const a = await setup();
    const b = await setup();
    await send(a, ago(1));
    const traffic = await getOverviewTraffic(b.reader, { now: () => new Date(NOW) });
    expect(traffic.last15).toBe(0);
    await expect(
      getOverviewTraffic({ ...b.reader, workspace: { id: a.ws } }, { now: () => new Date(NOW) }),
    ).rejects.toThrow();
    await expect(getOverviewWork({ ...b.reader, role: 'stranger' })).rejects.toBeInstanceOf(
      Forbidden,
    );
  });
});
