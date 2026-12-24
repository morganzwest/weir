// The engine's notification producers (BUILD_PLAN T4.5, SPEC FR-83, FR-122; D-29, D-32, D-133)
// against the real infra/postgres image, roles and migrations, with a fake clock and the in-memory
// job queue: a failed run tells owners, admins and builders; an approval step tells the members
// who may decide it; an SLA breach tells owners and admins; each in the transaction that caused it.

import {
  closeDatabase,
  configureDatabase,
  newId,
  type RunId,
  runMigrations,
  schema,
  type UserId,
  withTenant,
} from '@weir/db';
import type { NotificationNotice } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { approvalSlaDue } from './approvals';
import {
  drain,
  FakeQueue,
  linearFlow,
  makeTenant,
  publishFlow,
  scriptedHandlers,
  type Tenant,
  trigger,
} from './test/harness';
import { timeoutRun } from './timeout';
import type { EngineDeps } from './types';

const { approvals, members, notifications, users } = schema;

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

const ROLES = ['owner', 'admin', 'builder', 'approver', 'viewer'] as const;
type Role = (typeof ROLES)[number];
type Team = Record<Role, UserId>;

/** A tenant with one active member per role. */
async function team(): Promise<{ t: Tenant; people: Team }> {
  const t = await makeTenant();
  const people = Object.fromEntries(ROLES.map((role) => [role, newId('usr')])) as Team;
  await withTenant(t.ctx, async (tx) => {
    for (const role of ROLES) {
      await tx
        .insert(users)
        .values({ id: people[role], name: role, email: `${role}@${t.orgId}.test` });
      await tx
        .insert(members)
        .values({ id: newId('mem'), orgId: t.orgId, userId: people[role], role });
    }
  });
  return { t, people };
}

async function bellOf(t: Tenant, userId: UserId) {
  return withTenant({ ...t.ctx, userId }, (tx) =>
    tx
      .select({
        kind: notifications.kind,
        title: notifications.title,
        body: notifications.body,
        href: notifications.href,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .orderBy(asc(notifications.createdAt), asc(notifications.kind)),
  );
}

function depsOf(handlers: EngineDeps['handlers'], extra: Partial<EngineDeps> = {}): EngineDeps {
  return { clock, random: () => 0.5, handlers, queue, ...extra };
}

describe('run failed (FR-122)', () => {
  it('tells owners, admins and builders, with the error and a link to the run', async () => {
    const { t, people } = await team();
    await publishFlow(t, linearFlow([{ id: 'book', name: 'Create booking note' }]), {
      name: 'Early check-in',
    });
    const recorder = scriptedHandlers({
      book: () => ({ kind: 'failed', error: 'HTTP 503 from PMS', retryable: false }),
    });
    const [runId] = await trigger(t, clock, queue);
    await drain(queue, clock, depsOf(recorder.registry), { untilIdle: true });

    const expected = [
      {
        kind: 'run_failed',
        title: 'Run failed: Early check-in',
        body: 'Create booking note: HTTP 503 from PMS',
        href: `runs/${runId}`,
        createdAt: '2026-12-05T10:00:00.000Z',
      },
    ];
    for (const role of ['owner', 'admin', 'builder'] as const)
      expect(await bellOf(t, people[role])).toEqual(expected);
    for (const role of ['approver', 'viewer'] as const)
      expect(await bellOf(t, people[role])).toEqual([]);
  });

  it('raises nothing for a completed run and reports the run’s test flag', async () => {
    const { t, people } = await team();
    await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }]), { name: 'Fine' });
    const recorder = scriptedHandlers({
      b: (attempt) =>
        attempt === 1
          ? { kind: 'failed', error: 'Flaky', retryable: false }
          : { kind: 'completed', output: {} },
    });
    const seen: NotificationNotice[] = [];
    const notifier: EngineDeps['notifier'] = {
      notify: async (_tx, _tenant, input) => {
        seen.push(input.notice);
        return [];
      },
    };
    await trigger(t, clock, queue);
    await drain(queue, clock, depsOf(scriptedHandlers().registry), { untilIdle: true });
    expect(await bellOf(t, people.owner)).toEqual([]);

    await trigger(t, clock, queue);
    await drain(queue, clock, depsOf(recorder.registry, { notifier }), { untilIdle: true });
    expect(seen).toEqual([expect.objectContaining({ kind: 'run_failed', test: false })]);
    // The injected notifier replaced the default one.
    expect(await bellOf(t, people.owner)).toEqual([]);
  });
  it('a run timeout tells the injected notifier (Phase 4 review)', async () => {
    const { t, people } = await team();
    await publishFlow(
      t,
      linearFlow([
        {
          id: 'ok',
          type: 'approval',
          name: 'Sign-off',
          cfg: { title: 'T', role: 'admin', sla: 'PT4H' },
        },
        { id: 'after', name: 'After' },
      ]),
      { name: 'Slow' },
    );
    const [runId] = await trigger(t, clock, queue);
    await drain(queue, clock, depsOf(scriptedHandlers().registry));
    const seen: NotificationNotice[] = [];
    const notifier: EngineDeps['notifier'] = {
      notify: async (_tx, _tenant, input) => {
        seen.push(input.notice);
        return [];
      },
    };
    clock.set('2026-12-05T11:00:00.000Z');
    // Only what the timeout job needs, the notifier included.
    expect(await timeoutRun(runId as RunId, { clock, queue, notifier })).toBe('timed_out');
    expect(seen).toEqual([expect.objectContaining({ kind: 'run_failed', runId })]);
    expect((await bellOf(t, people.owner)).map((n) => n.kind)).toEqual(['approval_needed']);
  });
});

describe('approvals (FR-80, FR-83)', () => {
  async function parkedAt(t: Tenant, role: 'approver' | 'admin' | 'owner') {
    await publishFlow(
      t,
      linearFlow([
        {
          id: 'ok',
          type: 'approval',
          name: 'Finance approval',
          cfg: { title: 'Refund for {{ event.data.reservationId }}', role, sla: 'PT4H' },
        },
        { id: 'pay', name: 'Issue refund' },
      ]),
      { name: 'Refund' },
    );
    const [runId] = await trigger(t, clock, queue, { reservationId: 'AA-26001' });
    await drain(queue, clock, depsOf(scriptedHandlers().registry));
    const [approval] = await withTenant(t.ctx, (tx) =>
      tx
        .select({ id: approvals.id })
        .from(approvals)
        .where(eq(approvals.runId, runId as RunId)),
    );
    if (!approval) throw new Error('no approval');
    return approval.id;
  }

  it('tells the members who may decide an approver approval', async () => {
    const { t, people } = await team();
    const approvalId = await parkedAt(t, 'approver');
    const needed = {
      kind: 'approval_needed',
      title: 'Approval needed',
      body: 'Refund for AA-26001 · Refund',
      href: `approvals?approval=${approvalId}`,
      createdAt: '2026-12-05T10:00:00.000Z',
    };
    for (const role of ['owner', 'admin', 'approver'] as const)
      expect(await bellOf(t, people[role])).toEqual([needed]);
    for (const role of ['builder', 'viewer'] as const)
      expect(await bellOf(t, people[role])).toEqual([]);
  });

  it('narrows to admins and owners, and tells them when the SLA passes', async () => {
    const { t, people } = await team();
    const approvalId = await parkedAt(t, 'admin');
    expect(await bellOf(t, people.approver)).toEqual([]);

    clock.set('2026-12-05T14:00:00.000Z');
    expect(await approvalSlaDue(approvalId, depsOf(scriptedHandlers().registry))).toBe('breached');
    const past = {
      kind: 'approval_sla_breached',
      title: 'Approval past SLA',
      body: 'Refund for AA-26001 · Refund',
      href: `approvals?approval=${approvalId}`,
      createdAt: '2026-12-05T14:00:00.000Z',
    };
    for (const role of ['owner', 'admin'] as const) {
      const bell = await bellOf(t, people[role]);
      expect(bell).toHaveLength(2);
      expect(bell[1]).toEqual(past);
    }
    for (const role of ['builder', 'approver', 'viewer'] as const)
      expect(await bellOf(t, people[role])).toEqual([]);

    // A repeated SLA job finds the approval already marked and raises nothing more.
    expect(await approvalSlaDue(approvalId, depsOf(scriptedHandlers().registry))).toBe('inactive');
    expect(await bellOf(t, people.owner)).toHaveLength(2);
  });
});
