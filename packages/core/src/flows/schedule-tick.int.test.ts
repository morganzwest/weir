// schedule.tick against the real migrations, roles and gateway (SPEC §7.3, FR-20, SEC-01,
// ADR 0010).

import {
  closeDatabase,
  configureDatabase,
  type FlowId,
  flowTriggers,
  type JobQueue,
  runMigrations,
  scheduleTargets,
  schema,
  withTenant,
} from '@weir/db';
import { createFlowRouter } from '@weir/gateway';
import { blankFlowDraft, type FlowDraft, signUpSchema } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  archiveWorkspace,
  createWorkspace,
  getOrgGeneral,
  restoreWorkspace,
  type SettingsActor,
  updateOrgGeneral,
} from '../settings/settings';
import type { FlowActor } from './access';
import {
  createFlow,
  deleteFlow,
  pauseFlow,
  publishFlow,
  resumeFlow,
  saveFlowDraft,
} from './manage';
import { publishDueSchedules, restartSchedulesAfterRestore } from './schedule-tick';

const { events, runs } = schema;
const NAME = 'Morgan West';
const DAILY = '0 9 * * *';

const noQueue: JobQueue = {
  send: async () => 'job',
  schedule: async () => 'job',
  cancelQueued: async () => 0,
};

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: NAME,
      email: `owner${counter}@schedules.example`,
      password: 'correct horse battery staple',
      organisationName,
    }),
    { hashPassword: async (password: string) => `test-hash:${password.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, workspaceId = created.workspaceId): SettingsActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: NAME },
    },
    workspace: { id: workspaceId },
    role: 'owner',
    user: { id: created.userId, name: NAME },
  };
}

function scheduleDraft(cron: string, event = 'digest.sent'): FlowDraft {
  const draft = blankFlowDraft({ kind: 'schedule', name: 'schedule.daily_digest', cron });
  return {
    ...draft,
    nodes: [
      ...draft.nodes,
      { id: 'n2', type: 'emit', name: 'Say so', x: 400, y: 180, cfg: { event, data: {} } },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

describe('schedule.tick', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  /** A tick at `at`, as the engine's worker makes it, without a job queue. */
  const tick = (at: string, logger?: { error: ReturnType<typeof vi.fn> }) =>
    publishDueSchedules({
      clock: createFakeClock(at),
      gateway: { router: createFlowRouter({ queue: noQueue }) },
      ...(logger ? { logger: logger as never } : {}),
    });

  const scheduledFlow = async (actor: SettingsActor, through: string, cron = DAILY) => {
    const ws = actor.workspace.id;
    const flow = await createFlow(actor as FlowActor, ws, {
      name: `Daily digest ${++counter}`,
      draft: scheduleDraft(cron),
    });
    const published = await publishFlow(actor as FlowActor, ws, flow.id, {
      expectedRevision: flow.draftRevision,
      note: 'First version',
    });
    await setThrough(actor, flow.id, through);
    return {
      id: flow.id as FlowId,
      name: flow.name,
      revision: published.flow.draftRevision,
    };
  };

  const setThrough = (actor: SettingsActor, flowId: string, at: string) =>
    withTenant(actor.tenant, (tx) =>
      tx
        .update(flowTriggers)
        .set({ scheduledThrough: at })
        .where(eq(flowTriggers.flowId, flowId as FlowId)),
    );

  const throughOf = async (actor: SettingsActor, flowId: string) => {
    const [row] = await withTenant(actor.tenant, (tx) =>
      tx
        .select({ at: flowTriggers.scheduledThrough })
        .from(flowTriggers)
        .where(eq(flowTriggers.flowId, flowId as FlowId)),
    );
    return new Date(row?.at ?? 0).toISOString();
  };

  /** The scheduler's events of a flow, oldest first. */
  const firedOf = async (actor: SettingsActor, flowId: string) => {
    const rows = await withTenant(actor.tenant, (tx) =>
      tx.select().from(events).orderBy(asc(events.ts), asc(events.id)),
    );
    return rows
      .filter((row) => row.source.kind === 'schedule' && row.source.id === flowId)
      .map((row) => ({ firedAt: (row.data as { firedAt: string }).firedAt, status: row.status }));
  };

  const runsOf = (actor: SettingsActor, flowId: string) =>
    withTenant(actor.tenant, (tx) =>
      tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.flowId, flowId as FlowId)),
    );

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Stays');
  });

  // Each test looks at its own flows only.
  beforeEach(async () => {
    for (const created of [acme, bravo]) {
      await withTenant(actorOf(created).tenant, (tx) => tx.delete(flowTriggers));
    }
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('starts one run at the scheduled minute, not before and not again', async () => {
    const actor = actorOf(acme);
    const flow = await scheduledFlow(actor, '2026-07-01T08:00:00.000Z');
    expect(await tick('2026-07-02T07:59:30.000Z')).toEqual({ published: 0, blocked: 0, failed: 0 });
    expect(await runsOf(actor, flow.id)).toEqual([]);

    // 09:00 in the organisation's time zone, which is British Summer Time here.
    expect(await tick('2026-07-02T08:00:20.000Z')).toEqual({ published: 1, blocked: 0, failed: 0 });
    expect(await tick('2026-07-02T08:00:50.000Z')).toEqual({ published: 0, blocked: 0, failed: 0 });
    expect(await tick('2026-07-02T08:01:20.000Z')).toEqual({ published: 0, blocked: 0, failed: 0 });
    expect(await firedOf(actor, flow.id)).toEqual([
      { firedAt: '2026-07-02T08:00:00.000Z', status: 'accepted' },
    ]);
    expect(await runsOf(actor, flow.id)).toHaveLength(1);

    const [event] = (
      await withTenant(actor.tenant, (tx) => tx.select().from(events).orderBy(asc(events.ts)))
    ).filter((row) => row.source.id === flow.id);
    expect(event).toMatchObject({
      name: 'schedule.daily_digest',
      source: { kind: 'schedule', id: flow.id, label: flow.name },
    });
  });

  it('runs once when two engines tick at the same moment', async () => {
    const actor = actorOf(acme);
    const flow = await scheduledFlow(actor, '2026-07-01T08:00:00.000Z');
    const at = '2026-07-02T08:00:00.000Z';
    const results = await Promise.all([tick(at), tick(at), tick(at)]);
    expect(results.reduce((sum, r) => sum + r.published, 0)).toBe(1);
    expect(results.every((r) => r.blocked === 0 && r.failed === 0)).toBe(true);
    // No refused duplicate is left behind either.
    expect(await firedOf(actor, flow.id)).toHaveLength(1);
    expect(await runsOf(actor, flow.id)).toHaveLength(1);
  });

  it('runs once for the latest missed time after downtime', async () => {
    const actor = actorOf(acme);
    const flow = await scheduledFlow(actor, '2026-07-01T08:00:00.000Z');
    expect((await tick('2026-07-05T12:00:00.000Z')).published).toBe(1);
    expect((await tick('2026-07-05T12:01:00.000Z')).published).toBe(0);
    expect(await firedOf(actor, flow.id)).toEqual([
      { firedAt: '2026-07-05T08:00:00.000Z', status: 'accepted' },
    ]);
    expect((await tick('2026-07-06T08:00:00.000Z')).published).toBe(1);
  });

  it('runs each organisation’s flows in its own workspace and time zone', async () => {
    const [a, b] = [actorOf(acme), actorOf(bravo)];
    const before = await getOrgGeneral(b);
    await updateOrgGeneral(b, {
      name: before.name,
      timeZone: 'America/New_York',
      expectedUpdatedAt: before.updatedAt,
    });
    const aFlow = await scheduledFlow(a, '2026-07-01T20:00:00.000Z');
    const bFlow = await scheduledFlow(b, '2026-07-01T20:00:00.000Z');
    expect((await tick('2026-07-02T08:00:00.000Z')).published).toBe(1);
    expect(await firedOf(a, aFlow.id)).toHaveLength(1);
    expect(await firedOf(b, bFlow.id)).toEqual([]);
    expect((await tick('2026-07-02T13:00:00.000Z')).published).toBe(1);
    expect(await firedOf(b, bFlow.id)).toEqual([
      { firedAt: '2026-07-02T13:00:00.000Z', status: 'accepted' },
    ]);
    expect(await firedOf(a, bFlow.id)).toEqual([]);
    expect(await firedOf(a, aFlow.id)).toHaveLength(1);
  });

  it('skips paused and deleted flows, and does not catch up what a pause missed', async () => {
    const actor = actorOf(acme);
    const ws = actor.workspace.id;
    const flow = await scheduledFlow(actor, '2026-01-01T09:00:00.000Z');
    await pauseFlow(actor, ws, flow.id);
    expect((await scheduleTargets()).map((t) => t.flowId)).not.toContain(flow.id);
    expect((await tick('2026-01-02T09:00:00.000Z')).published).toBe(0);

    const resumedAt = Date.now();
    await resumeFlow(actor, ws, flow.id);
    expect(Date.parse(await throughOf(actor, flow.id))).toBeGreaterThan(resumedAt - 60_000);

    await deleteFlow(actor, ws, flow.id, { confirmName: flow.name });
    expect((await scheduleTargets()).map((t) => t.flowId)).not.toContain(flow.id);
  });

  it('does not publish for a flow that was paused after the tick listed it', async () => {
    const actor = actorOf(acme);
    const flow = await scheduledFlow(actor, '2026-07-01T08:00:00.000Z');
    const listed = await scheduleTargets();
    await pauseFlow(actor, actor.workspace.id, flow.id);
    const result = await publishDueSchedules({
      clock: createFakeClock('2026-07-02T08:00:00.000Z'),
      gateway: { router: createFlowRouter({ queue: noQueue }) },
      targets: async () => listed,
    });
    expect(result).toEqual({ published: 0, blocked: 0, failed: 0 });
    expect(await firedOf(actor, flow.id)).toEqual([]);
    expect(await throughOf(actor, flow.id)).toBe('2026-07-01T08:00:00.000Z');
  });

  it('uses the published schedule only, and starts a changed one from its publication', async () => {
    const actor = actorOf(acme);
    const ws = actor.workspace.id;
    const through = '2026-07-01T08:00:00.000Z';
    const flow = await scheduledFlow(actor, through);
    const save = async (draft: FlowDraft, expectedRevision: number) => {
      const saved = await saveFlowDraft(actor, ws, flow.id, { expectedRevision, draft });
      const change = { expectedRevision: saved.draftRevision, note: 'Changed' };
      return { publish: () => publishFlow(actor, ws, flow.id, change) };
    };

    // The same schedule with another step keeps its place.
    const first = await save(scheduleDraft(DAILY, 'digest.written'), flow.revision);
    const second = await first.publish();
    expect(await throughOf(actor, flow.id)).toBe(through);

    // A draft changes nothing until it is published.
    const changed = await save(scheduleDraft('30 9 * * *'), second.flow.draftRevision);
    expect(await throughOf(actor, flow.id)).toBe(through);
    const publishedAt = Date.now();
    await changed.publish();
    expect(Date.parse(await throughOf(actor, flow.id))).toBeGreaterThan(publishedAt - 60_000);
  });

  it('starts schedules again from now after a new time zone or a restored workspace', async () => {
    const owner = actorOf(acme);
    const { id: workspaceId } = await createWorkspace(owner, {
      name: 'Staging',
      copyPolicies: false,
    });
    const staging = actorOf(acme, workspaceId);
    const flow = await scheduledFlow(staging, '2026-01-01T09:00:00.000Z');

    await archiveWorkspace(owner, { workspaceId, confirmName: 'Staging' });
    expect((await scheduleTargets()).map((t) => t.flowId)).not.toContain(flow.id);
    let changedAt = Date.now();
    await restoreWorkspace(owner, workspaceId);
    expect(Date.parse(await throughOf(staging, flow.id))).toBeGreaterThan(changedAt - 60_000);

    await setThrough(staging, flow.id, '2026-01-01T09:00:00.000Z');
    const before = await getOrgGeneral(owner);
    changedAt = Date.now();
    await updateOrgGeneral(owner, {
      name: before.name,
      timeZone: 'Europe/Paris',
      expectedUpdatedAt: before.updatedAt,
    });
    expect(Date.parse(await throughOf(staging, flow.id))).toBeGreaterThan(changedAt - 60_000);
  });

  it('does not repeat a schedule after a restore, and touches no other workspace (ADR 0006)', async () => {
    const [restored, other] = [actorOf(acme), actorOf(bravo)];
    const through = '2026-01-01T09:00:00.000Z';
    const flow = await scheduledFlow(restored, through);
    const otherFlow = await scheduledFlow(other, through);
    const at = Date.now();
    await restartSchedulesAfterRestore({
      orgId: restored.tenant.orgId,
      workspaceId: restored.workspace.id,
    });
    expect(Date.parse(await throughOf(restored, flow.id))).toBeGreaterThan(at - 60_000);
    expect(await throughOf(other, otherFlow.id)).toBe(through);

    // Only the other workspace still has a missed time to catch up.
    expect(await tick('2026-01-05T20:00:00.000Z')).toEqual({ published: 1, blocked: 0, failed: 0 });
    expect(await firedOf(restored, flow.id)).toEqual([]);
    expect(await firedOf(other, otherFlow.id)).toHaveLength(1);
  });

  it('keeps a flow due when publishing fails, and still runs the others', async () => {
    const actor = actorOf(bravo);
    const through = '2026-07-01T20:00:00.000Z';
    const flows = [await scheduledFlow(actor, through), await scheduledFlow(actor, through)];
    const at = '2026-07-02T13:00:00.000Z';
    const router = createFlowRouter({ queue: noQueue });
    let calls = 0;
    const logger = { error: vi.fn() };
    const result = await publishDueSchedules({
      clock: createFakeClock(at),
      logger: logger as never,
      gateway: {
        router: {
          route: async (...args) => {
            calls += 1;
            if (calls === 1) throw new Error('queue down');
            return router.route(...args);
          },
        },
      },
    });
    expect(result).toEqual({ published: 1, blocked: 0, failed: 1 });
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect((await tick('2026-07-02T13:01:00.000Z')).published).toBe(1);
    for (const flow of flows) {
      expect(await firedOf(actor, flow.id)).toEqual([{ firedAt: at, status: 'accepted' }]);
    }
  });
});
