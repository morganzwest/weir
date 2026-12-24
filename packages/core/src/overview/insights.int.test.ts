// Overview widget reads against the real migrations and roles (D-312, FR-05): runs over a range by
// outcome with flow health and the heat strip, gateway traffic by source and block reason, the
// workspace's health (agents, guardrails, ledger, feed) and tenant isolation.

import {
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
import { getOverviewEvents, getOverviewHealth, getOverviewRuns } from './insights';
import { getOverviewWork } from './query';

const EVENT = 'guest.checkout.late_request';
// 10:30:20 UTC on a December day: Europe/London (the default zone) is UTC.
const NOW = Date.parse('2026-12-05T10:30:20.000Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);
const clock = { now: () => new Date(NOW) };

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
      email: `owner${counter}@insights.example`,
      password: 'correct horse battery staple',
      organisationName: `Insights ${counter}`,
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
    { clock: { now: () => at }, router: createFlowRouter({ queue: silentQueue }) },
  );
  return { event: result.event, runIds: result.routed.runIds as RunId[] };
}

async function setRun(s: Setup, runId: RunId, values: Partial<typeof schema.runs.$inferInsert>) {
  const { createdAt, ...rest } = values;
  if (Object.keys(rest).length > 0) {
    await withTenant(s.tenant, (tx) =>
      tx.update(schema.runs).set(rest).where(eq(schema.runs.id, runId)),
    );
  }
  // The runtime role may not rewrite created_at: back-date as the schema owner (IDs are safe).
  if (createdAt) {
    await pg.psql(`update runs set created_at = '${createdAt}' where id = '${runId}'`);
  }
}

async function publishedFlow(s: Setup) {
  const owner: FlowActor = { tenant: s.tenant, role: 'owner' };
  const flow = await createFlow(owner, s.ws, { name: 'Late checkout', draft: lateDraft() });
  await publishFlow(owner, s.ws, flow.id, { expectedRevision: 1, note: 'First version' });
  return flow;
}

describe('Overview widgets (D-312)', () => {
  it('buckets runs by outcome, finds failing flows and fills the heat strip', async () => {
    const s = await setup();
    const flow = await publishedFlow(s);
    const ids: RunId[] = [];
    for (let i = 0; i < 6; i += 1) {
      const sent = await send(s, ago(20 + i));
      const runId = sent.runIds[0];
      if (!runId) throw new Error('no run');
      ids.push(runId);
    }
    // Four runs created at 10:05 to 10:10 (bucket 10:00), one at 09:10, one two days ago.
    const finished = (createdMin: number, endedMin: number, ms: number) => ({
      createdAt: ago(createdMin).toISOString(),
      startedAt: new Date(ago(endedMin).getTime() - ms).toISOString(),
      endedAt: ago(endedMin).toISOString(),
    });
    await setRun(s, ids[0] as RunId, { status: 'completed', ...finished(25, 20, 2_000) });
    await setRun(s, ids[1] as RunId, { status: 'failed', ...finished(24, 19, 4_000) });
    await setRun(s, ids[2] as RunId, { status: 'failed', ...finished(23, 18, 6_000) });
    await setRun(s, ids[3] as RunId, {
      status: 'waiting',
      createdAt: ago(21).toISOString(),
      startedAt: ago(21).toISOString(),
    });
    await setRun(s, ids[4] as RunId, { status: 'completed', ...finished(80, 79, 1_000) });
    await setRun(s, ids[5] as RunId, {
      status: 'completed',
      ...finished(2 * 24 * 60, 2 * 24 * 60 - 1, 1_000),
    });
    await withTenant(s.tenant, (tx) =>
      tx.insert(schema.steps).values({
        id: newId('stp'),
        orgId: s.created.orgId,
        workspaceId: s.ws,
        runId: ids[1] as RunId,
        nodeId: 'n2',
        name: 'Notify desk',
        type: 'emit',
        status: 'failed',
        error: 'The PMS returned 503.',
        startedAt: ago(19).toISOString(),
        endedAt: ago(19).toISOString(),
        createdAt: ago(19).toISOString(),
      }),
    );

    const runs = await getOverviewRuns(s.reader, { range: 'today' }, clock);
    expect(runs.timeZone).toBe('Europe/London');
    expect(runs.unit).toBe('hour');
    expect(runs.buckets).toHaveLength(24);
    expect(runs.buckets[0]).toMatchObject({ at: '2026-12-05T00:00:00.000Z', label: '00:00' });
    expect(runs.nowIndex).toBe(10);
    expect(runs.buckets[11]?.future).toBe(true);
    expect(runs.buckets[10]).toMatchObject({
      succeeded: 1,
      failed: 2,
      inFlight: 1,
      cancelled: 0,
    });
    expect(runs.buckets[10]?.successRate).toBeCloseTo(1 / 3);
    expect(runs.buckets[9]).toMatchObject({ succeeded: 1, failed: 0 });
    expect(runs.totals).toMatchObject({
      runs: 5,
      succeeded: 2,
      failed: 2,
      inFlight: 1,
      startedByAgents: 0,
      busiest: 10,
    });
    expect(runs.totals.successRate).toBe(0.5);
    expect(runs.totals.p95Ms).toBeGreaterThan(4_000);

    expect(runs.flows).toHaveLength(1);
    expect(runs.flows[0]).toMatchObject({
      id: flow.id,
      name: 'Late checkout',
      status: 'failing',
      runs: 5,
      waiting: 1,
      finishedHour: 3,
      failedHour: 2,
      failingStep: { name: 'Notify desk', error: 'The PMS returned 503.', count: 1 },
    });

    expect(runs.heat.days).toHaveLength(7);
    expect(runs.heat.days[6]).toBe('Today');
    expect(runs.heat.counts[6]?.[10]).toBe(4);
    expect(runs.heat.counts[6]?.[9]).toBe(1);
    expect(runs.heat.counts[4]?.[10]).toBe(1);

    const week = await getOverviewRuns(s.reader, { range: '7d' }, clock);
    expect(week.unit).toBe('day');
    expect(week.buckets).toHaveLength(7);
    expect(week.totals.runs).toBe(6);
    expect(week.nowIndex).toBe(6);

    const work = await getOverviewWork(s.reader, clock);
    expect(work.recentSources[ids[0] as string]).toEqual({ kind: 'human', label: 'Morgan West' });
  });

  it('counts events by source and blocks by the check that failed', async () => {
    const s = await setup();
    await send(s, ago(3));
    await send(s, ago(5), { name: 'pms.booking.created', key: 'dup' });
    await send(s, ago(4), { name: 'pms.booking.created', key: 'dup' });
    await send(s, new Date(NOW - 26 * 60 * 60_000)); // yesterday: outside today

    const events = await getOverviewEvents(s.reader, { range: 'today' }, clock);
    expect(events).toMatchObject({ received: 3, accepted: 2, blocked: 1 });
    expect(events.bySource).toEqual([{ kind: 'human', count: 3 }]);
    expect(events.blockedByReason).toEqual([{ check: 'Idempotency', count: 1 }]);
    const day = await getOverviewEvents(s.reader, { range: '24h' }, clock);
    expect(day.received).toBe(3);
    const week = await getOverviewEvents(s.reader, { range: '7d' }, clock);
    expect(week.received).toBe(4);
  });

  it('reads agents, guardrails, the ledger and the feed', async () => {
    const s = await setup();
    const owner: FlowActor = { tenant: s.tenant, role: 'owner' };
    const contracts = await seedSampleContracts(owner, s.ws, 'arvel');
    await seedSampleAgents(owner, s.ws, 'arvel', contracts);
    await send(s, ago(5), { name: 'pms.booking.created', key: 'dup' });
    await send(s, ago(4), { name: 'pms.booking.created', key: 'dup' });

    const health = await getOverviewHealth(s.reader, { range: 'today' }, clock);
    expect(health.agents.length).toBeGreaterThan(0);
    for (const agent of health.agents) {
      expect(agent).toMatchObject({ replies: 0, calls: 0, handoffs: 0, spendTodayMicroPence: 0 });
    }
    expect(health.budget.dailyBudgetPence).toBeGreaterThan(0);
    expect(health.budget).toMatchObject({
      todayMicroPence: 0,
      monthMicroPence: 0,
      month: 'December',
      monthlyLimitPence: null,
    });
    expect(health.guardrails).toMatchObject({ blocked: 1, masked: 0, held: 0, previous: 0 });
    expect(health.ledger.headSeq).toBeGreaterThan(0);
    expect(health.ledger.headHash).toMatch(/^[0-9a-f]{64}$/);
    expect(health.ledger.verifiedAt).toBeNull();
    expect(health.feed.length).toBeGreaterThan(0);
    expect(health.feed.length).toBeLessThanOrEqual(8);
    const seqs = health.feed.map((f) => f.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));
    expect(health.handoffs).toEqual({ open: 0, oldestAt: null, byChannel: [] });
    expect(health.integrations).toEqual([]);
    expect(health.knowledge).toEqual({ sources: [], documents: 0 });
    expect(health.jev).toBeNull();
    expect(health.spendBuckets).toHaveLength(24);
  });

  it('stays inside the tenant and needs a member role', async () => {
    const a = await setup();
    const b = await setup();
    await publishedFlow(a);
    const sent = await send(a, ago(3));
    await setRun(a, sent.runIds[0] as RunId, { createdAt: ago(3).toISOString() });

    const runs = await getOverviewRuns(b.reader, { range: 'today' }, clock);
    expect(runs.totals.runs).toBe(0);
    expect(runs.flows).toEqual([]);
    expect((await getOverviewEvents(b.reader, { range: 'today' }, clock)).received).toBe(0);
    const health = await getOverviewHealth(b.reader, { range: 'today' }, clock);
    expect(health.feed.every((f) => f.subjectId !== sent.event.id)).toBe(true);
    expect(health.guardrails.blocked).toBe(0);

    const intruder = { ...b.reader, workspace: { id: a.ws } };
    await expect(getOverviewRuns(intruder, { range: 'today' }, clock)).rejects.toThrow();
    await expect(getOverviewEvents(intruder, { range: 'today' }, clock)).rejects.toThrow();
    await expect(getOverviewHealth(intruder, { range: 'today' }, clock)).rejects.toThrow();
    await expect(
      getOverviewHealth({ ...b.reader, role: 'stranger' }, { range: 'today' }, clock),
    ).rejects.toBeInstanceOf(Forbidden);
  });
});
