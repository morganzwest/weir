// The router inside gateway.publish() against the real infra/postgres image, roles, migrations and
// pg-boss (BUILD_PLAN T2.3, SPEC FR-23, §7.2, §7.3, risk R7, D-13, D-14, D-15, D-101, D-103): one
// event starts one queued run per matching flow with a `run.start` job, atomically with the event;
// filters, idempotency, trigger kinds, flow status and tenancy decide which flows start.

import {
  type AgentId,
  closeDatabase,
  configureDatabase,
  type EventId,
  type FlowId,
  newId,
  type OrgId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  DEFAULT_FLOW_SETTINGS,
  type FlowDefinition,
  type FlowTrigger,
  flowDefinitionSchema,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { raiseHandoff } from '../handoffs';
import { publish } from '../publish';
import { insertDefaultPolicy } from '../store';
import type { GatewayDeps, PublishInput, Router } from '../types';
import { createFlowRouter } from './router';

const {
  agents,
  agentSubscriptions,
  agentTurns,
  conversationClaims,
  flows,
  flowTriggers,
  flowVersions,
  runs,
  routeSkips,
  events,
} = schema;

const clock = createFakeClock('2026-12-05T10:00:00.000Z');
/** No router given: publish() uses the production flow router and the shared pg-boss producer. */
const deps: GatewayDeps = { clock };

const LATE = 'guest.checkout.late_request';
let pg: TestPostgres;

interface Tenant {
  orgId: OrgId;
  userId: UserId;
  ctx: TenantCtx;
  ws: WorkspaceId;
}

async function makeTenant(name: string): Promise<Tenant> {
  const orgId = newId('org');
  const userId = newId('usr');
  const ws = newId('ws');
  const ctx: TenantCtx = {
    orgId,
    workspaceIds: [ws],
    userId,
    actor: { kind: 'human', id: userId, label: 'Sam Tester' },
  };
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug) values (${orgId}, ${name}, ${`${name}-${orgId}`})`,
    );
    await tx.execute(
      sql`insert into workspaces (id, org_id, name) values (${ws}, ${orgId}, 'Production')`,
    );
    await insertDefaultPolicy(tx, { orgId, workspaceId: ws });
  });
  return { orgId, userId, ctx, ws };
}

function definition(
  trigger: FlowTrigger,
  options: { idempotency?: string; note?: string } = {},
): FlowDefinition {
  const cfg: Record<string, unknown> = { kind: trigger.kind, name: trigger.name };
  if (trigger.contractId) cfg.contractId = trigger.contractId;
  if (trigger.cron) cfg.cron = trigger.cron;
  if (trigger.filter) cfg.filter = trigger.filter;
  return flowDefinitionSchema.parse({
    schemaVersion: 1,
    trigger,
    settings: { ...DEFAULT_FLOW_SETTINGS, idempotency: options.idempotency ?? '' },
    nodes: [
      { id: 'n1', type: 'trigger', name: 'Trigger', x: 400, y: 40, cfg },
      {
        id: 'n2',
        type: 'emit',
        name: options.note ?? 'Ask for a reply',
        x: 400,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: { id: '{{ event.data.reservationId }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  });
}

const HASH = 'c'.repeat(64);

/** Publishes `def` as the flow's next version and points the routing index at it (as T2.2 does). */
async function publishVersion(t: Tenant, flowId: FlowId, version: number, def: FlowDefinition) {
  await withTenant(t.ctx, async (tx) => {
    await tx.insert(flowVersions).values({
      flowId,
      version,
      orgId: t.orgId,
      workspaceId: t.ws,
      definition: def as unknown as Record<string, unknown>,
      definitionHash: HASH,
      note: `Version ${version}`,
    });
    await tx
      .update(flows)
      .set({ status: 'active', currentVersion: version })
      .where(eq(flows.id, flowId));
    await tx.delete(flowTriggers).where(eq(flowTriggers.flowId, flowId));
    await tx.insert(flowTriggers).values({
      flowId,
      orgId: t.orgId,
      workspaceId: t.ws,
      version,
      kind: def.trigger.kind,
      name: def.trigger.name,
      contractId: (def.trigger.contractId ?? null) as never,
      cron: def.trigger.cron ?? null,
      filter: def.trigger.filter?.trim() ? def.trigger.filter : null,
    });
  });
}

async function makeFlow(
  t: Tenant,
  def: FlowDefinition,
  status: 'active' | 'paused' | 'draft' | 'deleted' = 'active',
): Promise<FlowId> {
  const flowId = newId('flw');
  await withTenant(t.ctx, (tx) =>
    tx.insert(flows).values({
      id: flowId,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: 'Late checkout',
      draft: def as unknown as Record<string, unknown>,
      draftHash: HASH,
    }),
  );
  if (status === 'draft') return flowId;
  await publishVersion(t, flowId, 1, def);
  if (status === 'paused') {
    await withTenant(t.ctx, (tx) =>
      tx.update(flows).set({ status: 'paused' }).where(eq(flows.id, flowId)),
    );
  }
  if (status === 'deleted') {
    await withTenant(t.ctx, async (tx) => {
      await tx.delete(flowTriggers).where(eq(flowTriggers.flowId, flowId));
      await tx
        .update(flows)
        .set({ deletedAt: '2026-12-05T09:00:00.000Z' })
        .where(eq(flows.id, flowId));
    });
  }
  return flowId;
}

function human(t: Tenant, patch: Partial<PublishInput> = {}): PublishInput {
  return {
    workspaceId: t.ws,
    name: LATE,
    data: { reservationId: 'AA-26001', requestedTime: '13:00', channel: 'WhatsApp' },
    source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
    principal: { kind: 'session', userId: t.userId },
    ...patch,
  };
}

async function runsOf(t: Tenant) {
  return withTenant(t.ctx, (tx) =>
    tx
      .select()
      .from(runs)
      .where(eq(runs.workspaceId, t.ws))
      .orderBy(asc(runs.createdAt), asc(runs.id)),
  );
}

async function skipsOf(t: Tenant) {
  return withTenant(t.ctx, (tx) =>
    tx.select().from(routeSkips).where(eq(routeSkips.workspaceId, t.ws)),
  );
}

/** `run.start` jobs for these runs, read as the superuser straight from the pg-boss schema. */
async function jobsFor(runIds: readonly string[]): Promise<{ runId: string; key: string }[]> {
  if (runIds.length === 0) return [];
  const list = runIds.map((id) => `'${id}'`).join(',');
  const out = await pg.psql(
    `select data->>'runId', singleton_key from pgboss.job where name = 'run.start' and data->>'runId' in (${list}) order by 1`,
  );
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [runId = '', key = ''] = line.split('|');
      return { runId, key };
    });
}

async function jobCount(): Promise<number> {
  return Number(await pg.psql(`select count(*) from pgboss.job where name = 'run.start'`));
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('router: runs and jobs (FR-23, §7.2)', () => {
  it('starts one queued run per matching flow, each with a run.start job, in the event transaction', async () => {
    const t = await makeTenant('tworuns');
    const other = await makeTenant('otherws');
    const def = definition({ kind: 'event', name: LATE });
    const first = await makeFlow(t, def);
    const second = await makeFlow(t, definition({ kind: 'event', name: LATE }, { note: 'Notify' }));
    // Not started: another event name, paused, never published, deleted, another tenant.
    await makeFlow(t, definition({ kind: 'event', name: 'guest.checkin.requested' }));
    await makeFlow(t, def, 'paused');
    await makeFlow(t, def, 'draft');
    await makeFlow(t, def, 'deleted');
    await makeFlow(other, def);

    const result = await publish(t.ctx, human(t), deps);
    expect(result.accepted).toBe(true);
    expect(result.routed.runIds).toHaveLength(2);

    const stored = await runsOf(t);
    expect(stored.map((r) => r.flowId).sort()).toEqual([first, second].sort());
    expect(stored.map((r) => r.id).sort()).toEqual([...result.routed.runIds].sort());
    for (const run of stored) {
      expect(run).toMatchObject({
        orgId: t.orgId,
        workspaceId: t.ws,
        flowVersion: 1,
        eventId: result.event.id,
        correlationId: result.event.correlationId,
        hop: 0,
        status: 'queued',
        cursor: 'n1',
        test: false,
        idempotencyKey: null,
        startedAt: null,
        endedAt: null,
        createdAt: result.event.ts,
      });
    }
    // FR-70: the snapshot is the pinned version's definition.
    expect(stored.find((r) => r.flowId === first)?.snapshot).toEqual(def);
    expect(await runsOf(other)).toEqual([]);

    // §7.3: one run.start job per run, de-duplicated by run ID.
    expect(await jobsFor(result.routed.runIds)).toEqual(
      [...result.routed.runIds].sort().map((runId) => ({ runId, key: runId })),
    );
  });

  it('rolls back the runs and their jobs with the event (risk R7)', async () => {
    const t = await makeTenant('rollback');
    await makeFlow(t, definition({ kind: 'event', name: LATE }));
    await makeFlow(t, definition({ kind: 'event', name: LATE }));
    const before = await jobCount();
    let startedRuns: string[] = [];
    const router = createFlowRouter();
    const failingAfterRouting: Router = {
      route: async (tx, tenant, event) => {
        const routed = await router.route(tx, tenant, event);
        startedRuns = routed.runIds;
        // Visible inside the transaction...
        expect(await tx.select({ id: runs.id }).from(runs)).toHaveLength(2);
        throw new Error('notify failed');
      },
    };
    await expect(publish(t.ctx, human(t), { clock, router: failingAfterRouting })).rejects.toThrow(
      'notify failed',
    );
    expect(startedRuns).toHaveLength(2);
    // ...and gone after the rollback: no event, no runs, no orphan jobs.
    expect(
      await withTenant(t.ctx, (tx) => tx.select().from(events).where(eq(events.workspaceId, t.ws))),
    ).toEqual([]);
    expect(await runsOf(t)).toEqual([]);
    expect(await jobsFor(startedRuns)).toEqual([]);
    expect(await jobCount()).toBe(before);
  });

  it('rolls back the event and the runs when a job cannot be sent', async () => {
    const t = await makeTenant('queuedown');
    await makeFlow(t, definition({ kind: 'event', name: LATE }));
    const router = createFlowRouter({
      queue: {
        send: async () => {
          throw new Error('queue unavailable');
        },
        schedule: async () => {
          throw new Error('queue unavailable');
        },
        cancelQueued: async () => {
          throw new Error('queue unavailable');
        },
      },
    });
    await expect(publish(t.ctx, human(t), { clock, router })).rejects.toThrow('queue unavailable');
    expect(
      await withTenant(t.ctx, (tx) => tx.select().from(events).where(eq(events.workspaceId, t.ws))),
    ).toEqual([]);
    expect(await runsOf(t)).toEqual([]);
  });

  it('skips a flow whose stored definition no longer parses, without failing the event', async () => {
    const t = await makeTenant('broken');
    const good = await makeFlow(t, definition({ kind: 'event', name: LATE }));
    const broken = await makeFlow(t, definition({ kind: 'event', name: LATE }));
    await publishVersion(t, broken, 2, {
      schemaVersion: 1,
      trigger: { kind: 'event', name: LATE },
    } as never);
    const result = await publish(t.ctx, human(t), deps);
    expect(result.accepted).toBe(true);
    expect((await runsOf(t)).map((r) => r.flowId)).toEqual([good]);
  });

  it('never routes a blocked event (FR-24)', async () => {
    const t = await makeTenant('blocked');
    await makeFlow(t, definition({ kind: 'event', name: LATE }));
    const result = await publish(t.ctx, human(t, { principal: null }), deps);
    expect(result.accepted).toBe(false);
    expect(result.routed.runIds).toEqual([]);
    expect(await runsOf(t)).toEqual([]);
  });

  it('pins each run to the live version; runs in flight keep theirs (FR-66, FR-70)', async () => {
    const t = await makeTenant('versions');
    const v1 = definition({ kind: 'event', name: LATE });
    const flowId = await makeFlow(t, v1);
    const first = await publish(t.ctx, human(t), deps);
    const v2 = definition({ kind: 'event', name: LATE }, { note: 'Ask politely' });
    await publishVersion(t, flowId, 2, v2);
    const second = await publish(t.ctx, human(t), deps);

    const stored = await runsOf(t);
    expect(stored.map((r) => [r.id, r.flowVersion])).toEqual([
      [first.routed.runIds[0], 1],
      [second.routed.runIds[0], 2],
    ]);
    expect(stored[0]?.snapshot).toEqual(v1);
    expect(stored[1]?.snapshot).toEqual(v2);
  });

  it('labels runs of test events as test runs (FR-67, D-103)', async () => {
    const t = await makeTenant('testevents');
    await makeFlow(t, definition({ kind: 'event', name: LATE }));
    const result = await publish(t.ctx, human(t, { test: true }), deps);
    const [run] = await runsOf(t);
    expect(run?.id).toBe(result.routed.runIds[0]);
    expect(run?.test).toBe(true);
    expect(run?.flowVersion).toBe(1);
  });
});

describe('router: trigger kinds (D-13, D-103)', () => {
  it('starts webhook flows only for events a verified webhook sent', async () => {
    const t = await makeTenant('webhooks');
    const flowId = await makeFlow(t, definition({ kind: 'webhook', name: 'pms.booking.created' }));
    const byHuman = await publish(t.ctx, human(t, { name: 'pms.booking.created' }), deps);
    expect(byHuman.routed.runIds).toEqual([]);

    const webhookId = newId('whk');
    const byWebhook = await publish(
      t.ctx,
      {
        workspaceId: t.ws,
        name: 'pms.booking.created',
        data: { reservationId: 'AA-26002' },
        source: { kind: 'webhook', id: webhookId, label: 'PMS bookings' },
        principal: { kind: 'webhook', webhookId, workspaceId: t.ws, signatureVerified: true },
        idempotencyBasis: { kind: 'webhook', bodySha256: 'd'.repeat(64) },
      },
      deps,
    );
    expect(byWebhook.accepted).toBe(true);
    expect((await runsOf(t)).map((r) => [r.id, r.flowId])).toEqual([
      [byWebhook.routed.runIds[0], flowId],
    ]);
  });

  it('starts contract flows by contract name until events carry a contract ID', async () => {
    const t = await makeTenant('contracts');
    const contractId = newId('ctr');
    const flowId = await makeFlow(t, definition({ kind: 'contract', name: LATE, contractId }));
    const result = await publish(t.ctx, human(t), deps);
    expect((await runsOf(t)).map((r) => [r.id, r.flowId])).toEqual([
      [result.routed.runIds[0], flowId],
    ]);
  });

  it('starts a schedule flow only for the scheduler event addressed to it', async () => {
    const t = await makeTenant('schedules');
    const trigger: FlowTrigger = {
      kind: 'schedule',
      name: 'schedule.daily_digest',
      cron: '0 7 * * *',
    };
    const target = await makeFlow(t, definition(trigger));
    const sibling = await makeFlow(t, definition(trigger));
    const tick = (flowId: FlowId, minute: string): PublishInput => ({
      workspaceId: t.ws,
      name: 'schedule.daily_digest',
      data: { firedAt: minute },
      source: { kind: 'schedule', id: flowId, label: 'Daily digest' },
      principal: { kind: 'internal', service: 'scheduler', id: flowId, workspaceId: t.ws },
      idempotencyBasis: { kind: 'schedule', flowId, scheduledFor: minute },
    });
    const result = await publish(t.ctx, tick(target, '2026-12-05T07:00:00.000Z'), deps);
    expect(result.accepted).toBe(true);
    expect((await runsOf(t)).map((r) => r.flowId)).toEqual([target]);
    expect(sibling).not.toBe(target);
    expect(
      (await publish(t.ctx, human(t, { name: 'schedule.daily_digest' }), deps)).routed.runIds,
    ).toEqual([]);
  });
});

describe('router: trigger filter (D-14)', () => {
  it('starts a run only when the filter matches, and writes nothing otherwise', async () => {
    const t = await makeTenant('filters');
    const flowId = await makeFlow(
      t,
      definition({ kind: 'event', name: LATE, filter: 'event.data.channel == "WhatsApp"' }),
    );
    const email = await publish(
      t.ctx,
      human(t, { data: { reservationId: 'AA-26001', channel: 'Email' } }),
      deps,
    );
    expect(email.accepted).toBe(true);
    expect(email.routed.runIds).toEqual([]);
    const missing = await publish(t.ctx, human(t, { data: { reservationId: 'AA-26001' } }), deps);
    expect(missing.routed.runIds).toEqual([]);
    expect(await runsOf(t)).toEqual([]);
    expect(await skipsOf(t)).toEqual([]);

    const whatsapp = await publish(t.ctx, human(t), deps);
    expect((await runsOf(t)).map((r) => [r.id, r.flowId])).toEqual([
      [whatsapp.routed.runIds[0], flowId],
    ]);
  });

  it('supports && and || and in-lists', async () => {
    const t = await makeTenant('filterops');
    await makeFlow(
      t,
      definition({
        kind: 'event',
        name: LATE,
        filter:
          'event.data.channel in ["WhatsApp", "SMS"] && event.data.vip == true || event.data.priority == 1',
      }),
    );
    const outcomes = [];
    for (const data of [
      { channel: 'SMS', vip: true },
      { channel: 'SMS', vip: false },
      { channel: 'Email', vip: true },
      { channel: 'Email', priority: 1 },
      { channel: 'Email', priority: '1' },
    ]) {
      outcomes.push((await publish(t.ctx, human(t, { data }), deps)).routed.runIds.length);
    }
    expect(outcomes).toEqual([1, 0, 0, 1, 0]);
  });
});

describe('router: flow idempotency (D-15)', () => {
  const idempotency = '{{ event.data.reservationId }}:{{ event.data.requestedTime }}';

  it('skips a duplicate request inside the window and records why', async () => {
    const t = await makeTenant('idem');
    const flowId = await makeFlow(t, definition({ kind: 'event', name: LATE }, { idempotency }));
    // Another flow on the same event without an expression still starts every time.
    const plain = await makeFlow(t, definition({ kind: 'event', name: LATE }));

    clock.set('2026-12-05T10:00:00.000Z');
    const first = await publish(t.ctx, human(t), deps);
    expect(first.routed.runIds).toHaveLength(2);
    const [keyed] = (await runsOf(t)).filter((r) => r.flowId === flowId);
    expect(keyed?.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    // The key is a hash: no business data in the column (D-103).
    expect(keyed?.idempotencyKey).not.toContain('AA-26001');

    clock.advance(30 * 60_000);
    const duplicate = await publish(t.ctx, human(t), deps);
    expect(duplicate.accepted).toBe(true);
    expect(duplicate.routed.runIds).toHaveLength(1);
    const latest = (await runsOf(t)).at(-1);
    expect(latest?.flowId).toBe(plain);
    expect(await skipsOf(t)).toEqual([
      expect.objectContaining({
        eventId: duplicate.event.id,
        flowId,
        flowVersion: 1,
        reason: 'duplicate',
        duplicateOf: keyed?.id,
      }),
    ]);

    // A different requested time is a different request.
    const otherTime = await publish(
      t.ctx,
      human(t, { data: { reservationId: 'AA-26001', requestedTime: '14:00' } }),
      deps,
    );
    expect(otherTime.routed.runIds).toHaveLength(2);
  });

  it('starts again once the policy window has passed', async () => {
    const t = await makeTenant('idemwindow');
    await makeFlow(t, definition({ kind: 'event', name: LATE }, { idempotency }));
    clock.set('2026-12-05T10:00:00.000Z');
    expect((await publish(t.ctx, human(t), deps)).routed.runIds).toHaveLength(1);
    // The window is `policy.idem_window_min` (60 by default) and excludes its start, as the
    // gateway's own idempotency check does.
    clock.advance(60 * 60_000 - 1);
    expect((await publish(t.ctx, human(t), deps)).routed.runIds).toEqual([]);
    clock.advance(1);
    expect((await publish(t.ctx, human(t), deps)).routed.runIds).toHaveLength(1);
  });

  it('does not count failed or cancelled runs, and bypasses replays and test events', async () => {
    const t = await makeTenant('idembypass');
    await makeFlow(t, definition({ kind: 'event', name: LATE }, { idempotency }));
    clock.set('2026-12-05T10:00:00.000Z');
    const first = await publish(t.ctx, human(t), deps);
    const firstRun = first.routed.runIds[0] as RunId;
    await withTenant(t.ctx, (tx) =>
      tx.update(runs).set({ status: 'cancelled' }).where(eq(runs.id, firstRun)),
    );
    clock.advance(1_000);
    const again = await publish(t.ctx, human(t), deps);
    expect(again.routed.runIds).toHaveLength(1);

    clock.advance(1_000);
    expect((await publish(t.ctx, human(t), deps)).routed.runIds).toEqual([]);

    clock.advance(1_000);
    const replay = await publish(
      t.ctx,
      human(t, {
        meta: { replayOf: first.event.id },
        source: { kind: 'human', id: t.userId, label: 'Sam Tester (replay)' },
      }),
      deps,
    );
    expect(replay.routed.runIds).toHaveLength(1);
    const test = await publish(t.ctx, human(t, { test: true }), deps);
    expect(test.routed.runIds).toHaveLength(1);
    const stored = await runsOf(t);
    expect(
      stored
        .filter((r) => r.idempotencyKey === null)
        .map((r) => r.id)
        .sort(),
    ).toEqual([replay.routed.runIds[0], test.routed.runIds[0]].sort());
  });

  it('starts every time when a key path is missing', async () => {
    const t = await makeTenant('idemmissing');
    await makeFlow(t, definition({ kind: 'event', name: LATE }, { idempotency }));
    const data = { reservationId: 'AA-26001' };
    expect((await publish(t.ctx, human(t, { data }), deps)).routed.runIds).toHaveLength(1);
    expect((await publish(t.ctx, human(t, { data }), deps)).routed.runIds).toHaveLength(1);
  });
});

describe('router: concurrency', () => {
  it('creates exactly one run for concurrent duplicates (workspace lock, D-77)', async () => {
    const t = await makeTenant('idemrace');
    await makeFlow(
      t,
      definition({ kind: 'event', name: LATE }, { idempotency: '{{ event.data.reservationId }}' }),
    );
    clock.set('2026-12-05T12:00:00.000Z');
    const results = await Promise.all(
      Array.from({ length: 8 }, () => publish(t.ctx, human(t), deps)),
    );
    expect(results.flatMap((r) => r.routed.runIds)).toHaveLength(1);
    expect(await runsOf(t)).toHaveLength(1);
    expect(await skipsOf(t)).toHaveLength(7);
  });
});

describe('router: agent turns (FR-23, FR-43, D-123)', () => {
  const MESSAGE = 'guest.message.received';

  async function makeAgent(
    t: Tenant,
    options: {
      status?: 'active' | 'paused';
      deleted?: boolean;
      subscribe?: string;
      inboxKeys?: string[];
      takesTurns?: boolean;
      turnPriority?: number;
    } = {},
  ): Promise<AgentId> {
    const id = newId('ag');
    await withTenant(t.ctx, async (tx) => {
      await tx.insert(agents).values({
        id,
        orgId: t.orgId,
        workspaceId: t.ws,
        name: `Guest Experience ${id.slice(-6)}`,
        purpose: 'Front line for guest conversations.',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'You are Guest Experience.',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 4000,
        status: options.status ?? 'active',
        deletedAt: options.deleted ? '2026-12-05T09:00:00.000Z' : null,
        inboxKeys: options.inboxKeys ?? [],
        takesTurns: options.takesTurns ?? false,
        turnPriority: options.turnPriority ?? 100,
      });
      await tx.insert(agentSubscriptions).values({
        agentId: id,
        eventName: options.subscribe ?? MESSAGE,
        orgId: t.orgId,
        workspaceId: t.ws,
      });
    });
    return id;
  }

  const guestMessage = (t: Tenant, patch: Partial<PublishInput> = {}): PublishInput =>
    human(t, {
      name: MESSAGE,
      data: {
        conversationId: 'conv-7',
        channel: 'webchat',
        guestName: 'Maya Lindqvist',
        message: '  Can I check in at 11 tomorrow?  ',
      },
      ...patch,
    });

  async function turnJobs(turnIds: readonly string[]) {
    if (turnIds.length === 0) return [];
    const list = turnIds.map((id) => `'${id}'`).join(',');
    const out = await pg.psql(
      `select data->>'turnId', data->>'agentId', data->>'eventId', singleton_key from pgboss.job where name = 'agent.turn' and data->>'turnId' in (${list}) order by 1`,
    );
    return out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [turnId = '', agentId = '', eventId = '', key = ''] = line.split('|');
        return { turnId, agentId, eventId, key };
      });
  }

  it('queues one turn and one agent.turn job per active subscribed agent, with the event', async () => {
    const t = await makeTenant('turns');
    const first = await makeAgent(t);
    const second = await makeAgent(t);
    // Not queued: paused, deleted, subscribed to another event.
    await makeAgent(t, { status: 'paused' });
    await makeAgent(t, { deleted: true });
    await makeAgent(t, { subscribe: 'guest.review.posted' });
    clock.set('2026-12-05T13:00:00.000Z');

    const result = await publish(t.ctx, guestMessage(t), deps);
    expect(result.accepted).toBe(true);
    expect(result.routed.turnIds).toHaveLength(2);
    const stored = await withTenant(t.ctx, (tx) =>
      tx.select().from(agentTurns).where(eq(agentTurns.workspaceId, t.ws)),
    );
    expect(stored.map((r) => r.agentId).sort()).toEqual([first, second].sort());
    for (const turn of stored) {
      expect(turn).toMatchObject({
        eventId: result.event.id,
        correlationId: result.event.correlationId,
        conversationId: 'conv-7',
        message: 'Can I check in at 11 tomorrow?',
        status: 'queued',
        action: null,
        createdAt: result.event.ts,
      });
    }
    const jobs = await turnJobs(result.routed.turnIds);
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(job.eventId).toBe(result.event.id);
      expect(job.key).toBe(job.turnId);
      expect(stored.find((r) => r.id === job.turnId)?.agentId).toBe(job.agentId);
    }
  });

  it('starts no turn for test events or blocked events', async () => {
    const t = await makeTenant('noturns');
    const agentId = await makeAgent(t);
    const test = await publish(t.ctx, guestMessage(t, { test: true }), deps);
    expect(test.routed.turnIds).toEqual([]);
    const blocked = await publish(t.ctx, guestMessage(t, { principal: null }), deps);
    expect(blocked.accepted).toBe(false);
    const stored = await withTenant(t.ctx, (tx) =>
      tx.select({ id: agentTurns.id }).from(agentTurns).where(eq(agentTurns.workspaceId, t.ws)),
    );
    expect(stored).toEqual([]);
    expect(agentId).toMatch(/^ag_/);
  });

  describe('inboxes and taking turns (D-355)', () => {
    let sent = 0;
    /** A HubSpot-style message in `conversationId`, from `inboxKey` when given. */
    const message = (t: Tenant, conversationId: string, inboxKey?: string): PublishInput => {
      sent += 1;
      return guestMessage(t, {
        data: {
          conversationId,
          channel: 'Email',
          guestName: 'Maya Lindqvist',
          message: `Message ${sent}`,
        },
        meta: { conversationId, ...(inboxKey ? { inboxKey } : {}) },
      });
    };
    const answeredBy = async (t: Tenant, input: PublishInput): Promise<AgentId[]> => {
      const result = await publish(t.ctx, input, deps);
      expect(result.accepted).toBe(true);
      const rows = await withTenant(t.ctx, (tx) =>
        tx
          .select({ agentId: agentTurns.agentId })
          .from(agentTurns)
          .where(eq(agentTurns.eventId, result.event.id as EventId)),
      );
      return rows.map((r) => r.agentId).sort();
    };
    const claimOf = async (t: Tenant, conversationId: string) => {
      const [row] = await withTenant(t.ctx, (tx) =>
        tx
          .select({ agentId: conversationClaims.agentId })
          .from(conversationClaims)
          .where(eq(conversationClaims.conversationId, conversationId)),
      );
      return row?.agentId ?? null;
    };
    const setAgent = (t: Tenant, id: AgentId, patch: Partial<typeof agents.$inferInsert>) =>
      withTenant(t.ctx, (tx) => tx.update(agents).set(patch).where(eq(agents.id, id)));

    it('gives an agent limited to some inboxes only messages from those inboxes', async () => {
      const t = await makeTenant('inboxes');
      const sales = await makeAgent(t, { inboxKeys: ['hubspot:1:10'] });
      const support = await makeAgent(t, { inboxKeys: ['hubspot:1:20', 'hubspot:2:20'] });
      const everyone = await makeAgent(t);
      clock.set('2026-12-14T09:00:00.000Z');
      expect(await answeredBy(t, message(t, 'hubspot-1-500', 'hubspot:1:10'))).toEqual(
        [sales, everyone].sort(),
      );
      expect(await answeredBy(t, message(t, 'hubspot-2-501', 'hubspot:2:20'))).toEqual(
        [support, everyone].sort(),
      );
      // An inbox nobody is limited to, and a message with no inbox (web chat), reach the rest.
      expect(await answeredBy(t, message(t, 'hubspot-1-502', 'hubspot:1:30'))).toEqual([everyone]);
      expect(await answeredBy(t, message(t, 'conv-web-1'))).toEqual(
        [sales, support, everyone].sort(),
      );
    });

    it('gives a conversation to one agent that takes turns, and keeps it there', async () => {
      const t = await makeTenant('turntaking');
      const second = await makeAgent(t, { takesTurns: true, turnPriority: 50 });
      const first = await makeAgent(t, { takesTurns: true, turnPriority: 10 });
      const alongside = await makeAgent(t);
      clock.set('2026-12-14T09:00:00.000Z');
      expect(await answeredBy(t, message(t, 'conv-turn-1'))).toEqual([first, alongside].sort());
      expect(await claimOf(t, 'conv-turn-1')).toBe(first);

      // A new conversation goes to the first in turn as well; the claim is per conversation.
      expect(await answeredBy(t, message(t, 'conv-turn-2'))).toEqual([first, alongside].sort());

      // The holder is paused: the conversation moves to the next in turn, and stays there.
      await setAgent(t, first, { status: 'paused' });
      clock.set('2026-12-14T10:00:00.000Z');
      expect(await answeredBy(t, message(t, 'conv-turn-1'))).toEqual([second, alongside].sort());
      await setAgent(t, first, { status: 'active' });
      expect(await answeredBy(t, message(t, 'conv-turn-1'))).toEqual([second, alongside].sort());
      expect(await claimOf(t, 'conv-turn-1')).toBe(second);

      // A claim unused for more than 7 days is free again: the first in turn takes it.
      clock.set('2026-12-21T10:00:01.000Z');
      expect(await answeredBy(t, message(t, 'conv-turn-1'))).toEqual([first, alongside].sort());
      expect(await claimOf(t, 'conv-turn-1')).toBe(first);
    });

    it('moves a conversation when its holder no longer answers that inbox', async () => {
      const t = await makeTenant('turninbox');
      const first = await makeAgent(t, { takesTurns: true, turnPriority: 1 });
      const second = await makeAgent(t, { takesTurns: true, turnPriority: 2 });
      clock.set('2026-12-14T09:00:00.000Z');
      expect(await answeredBy(t, message(t, 'hubspot-1-600', 'hubspot:1:10'))).toEqual([first]);
      await setAgent(t, first, { inboxKeys: ['hubspot:1:20'] });
      expect(await answeredBy(t, message(t, 'hubspot-1-600', 'hubspot:1:10'))).toEqual([second]);
    });

    it('does not claim Playground conversations or messages without a conversation', async () => {
      const t = await makeTenant('turnplay');
      const first = await makeAgent(t, { takesTurns: true, turnPriority: 1 });
      const second = await makeAgent(t, { takesTurns: true, turnPriority: 2 });
      clock.set('2026-12-14T09:00:00.000Z');
      expect(await answeredBy(t, message(t, 'play-abcdefghijklmnopqrstuv'))).toEqual(
        [first, second].sort(),
      );
      expect(await claimOf(t, 'play-abcdefghijklmnopqrstuv')).toBeNull();
    });

    it('frees the conversation when it is handed to people', async () => {
      const t = await makeTenant('turnhandoff');
      const first = await makeAgent(t, { takesTurns: true });
      clock.set('2026-12-14T09:00:00.000Z');
      expect(await answeredBy(t, message(t, 'conv-turn-9'))).toEqual([first]);
      expect(await claimOf(t, 'conv-turn-9')).toBe(first);
      await withTenant(t.ctx, (tx) =>
        raiseHandoff(
          tx,
          t.ctx,
          {
            workspaceId: t.ws,
            trigger: 'contract',
            actor: { kind: 'agent', id: first, label: 'Guest desk' },
            reason: 'The guest asked for a person.',
            conversationId: 'conv-turn-9',
            sourceKey: `turn:${newId('turn')}`,
            guestTold: true,
            now: new Date('2026-12-14T09:01:00.000Z'),
          },
          { notifier: { notify: async () => {} } as never },
        ),
      );
      expect(await claimOf(t, 'conv-turn-9')).toBeNull();
    });
  });
});
