// member_covers, alert_preferences and push_subscriptions (D-280, D-281, D-282, SEC-01): tenant
// isolation, per-member writes, grants and check constraints; and the notifier's cover expansion,
// delegation audience and alerts channel. Runs against the real infra/postgres image, roles and
// migrations.

import { QUEUE_NAMES } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type UserId, type WorkspaceId } from './ids';
import type { JobQueue } from './job-queue';
import { runMigrations } from './migrate';
import { activeCoversOf, alertsChannel, createNotifier } from './notifications';
import {
  alertPreferences,
  memberCovers,
  members,
  notifications,
  organisations,
  pushSubscriptions,
  users,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Alert tables test' };
const SEALED = 'cv1.eyJwIjoibG9jYWwtZmlsZSJ9';
// 10:00 UTC on 8 Dec 2026 is 8 Dec in London and 9 Dec in Auckland.
const NOW = new Date('2026-12-08T13:00:00.000Z');
const HASH = (n: number) => n.toString(16).padStart(64, '0');

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

async function failure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return sqlState(error);
  }
  throw new Error('Expected the statement to fail.');
}

const INSUFFICIENT_PRIVILEGE = '42501';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

type Person = 'owner' | 'admin' | 'approver' | 'approver2' | 'viewer';

interface Tenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  ctx: TenantCtx;
  users: Record<Person, UserId>;
}

const asUser = (tenant: Tenant, userId: UserId): TenantCtx => ({ ...tenant.ctx, userId });

async function seedTenant(name: string, timeZone = 'Europe/London'): Promise<Tenant> {
  const orgId = newId('org');
  const workspaceId = newId('ws');
  const ctx: TenantCtx = { orgId, workspaceIds: [workspaceId], actor };
  const people: Person[] = ['owner', 'admin', 'approver', 'approver2', 'viewer'];
  const ids = Object.fromEntries(people.map((p) => [p, newId('usr')])) as Tenant['users'];
  await withTenant(ctx, async (tx) => {
    for (const p of people) {
      await tx
        .insert(users)
        .values({ id: ids[p], name: `${name} ${p}`, email: `${p}@${name}-${orgId}.test` });
    }
    await tx.insert(organisations).values({ id: orgId, name, slug: `${name}-${orgId}`, timeZone });
    await tx.insert(workspaces).values({ id: workspaceId, orgId, name: 'Main' });
    for (const p of people) {
      await tx.insert(members).values({
        id: newId('mem'),
        orgId,
        userId: ids[p],
        role: p === 'approver2' ? 'approver' : p,
      });
    }
  });
  return { orgId, workspaceId, ctx, users: ids };
}

function coverRow(
  tenant: Tenant,
  patch: Partial<typeof memberCovers.$inferInsert> = {},
): typeof memberCovers.$inferInsert {
  return {
    id: newId('cov'),
    orgId: tenant.orgId,
    userId: tenant.users.admin,
    coverUserId: tenant.users.approver,
    startsOn: '2026-12-07',
    endsOn: '2026-12-11',
    ...patch,
  };
}

function deviceRow(
  tenant: Tenant,
  userId: UserId,
  n: number,
): typeof pushSubscriptions.$inferInsert {
  return {
    id: newId('psh'),
    orgId: tenant.orgId,
    userId,
    endpointHash: HASH(n),
    endpointHost: 'fcm.googleapis.com',
    subscriptionEnc: SEALED,
    deviceLabel: `Device ${n}`,
  };
}

function recordingQueue(): JobQueue & { sent: Array<{ queue: string; data: unknown }> } {
  const sent: Array<{ queue: string; data: unknown }> = [];
  return {
    sent,
    async send(_tx, queue, data) {
      sent.push({ queue, data });
      return 'job';
    },
    async schedule() {
      return 'job';
    },
    async cancelQueued() {
      return 0;
    },
  };
}

describe('alert tables and the notifier', () => {
  let pg: TestPostgres;
  let a: Tenant;
  let b: Tenant;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    a = await seedTenant('acme');
    b = await seedTenant('bravo', 'Pacific/Auckland');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('keeps covers inside their organisation and checks them', async () => {
    const aCover = coverRow(a);
    await withTenant(a.ctx, (tx) => tx.insert(memberCovers).values(aCover));
    await withTenant(b.ctx, (tx) => tx.insert(memberCovers).values(coverRow(b)));
    const seen = await withTenant(a.ctx, (tx) => tx.select().from(memberCovers));
    expect(seen.map((row) => row.id)).toEqual([aCover.id]);
    expect(seen[0]?.startsOn).toBe('2026-12-07');
    // Another organisation's members cannot be named, nor rows written for it.
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(memberCovers).values(coverRow(b, { orgId: b.orgId }))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // One open cover per member; no self cover; dates in order and at most 365 days.
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(memberCovers).values(coverRow(a)))),
    ).toBe(UNIQUE_VIOLATION);
    for (const patch of [
      { userId: a.users.owner, coverUserId: a.users.owner },
      { userId: a.users.owner, startsOn: '2026-12-10', endsOn: '2026-12-09' },
      { userId: a.users.owner, startsOn: '2026-01-01', endsOn: '2027-01-01' },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.insert(memberCovers).values(coverRow(a, patch))),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    // Covers end; they are never deleted and never change whose they are.
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(memberCovers).where(eq(memberCovers.id, aCover.id))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(memberCovers)
            .set({ userId: a.users.owner })
            .where(eq(memberCovers.id, aCover.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const updated = await withTenant(b.ctx, (tx) =>
      tx
        .update(memberCovers)
        .set({ endsOn: '2026-12-31' })
        .where(eq(memberCovers.id, aCover.id))
        .returning({ id: memberCovers.id }),
    );
    expect(updated).toEqual([]);
  });

  it('lets only the member write their preferences, and everyone in the organisation read them', async () => {
    const row = {
      id: newId('alp'),
      orgId: a.orgId,
      userId: a.users.approver,
      emailKinds: ['approval_needed'],
      pushKinds: [],
    };
    // Someone else (or a machine context) cannot set a member's preferences.
    expect(
      await failure(
        withTenant(asUser(a, a.users.owner), (tx) => tx.insert(alertPreferences).values(row)),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await failure(withTenant(a.ctx, (tx) => tx.insert(alertPreferences).values(row)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    await withTenant(asUser(a, a.users.approver), (tx) => tx.insert(alertPreferences).values(row));
    const byOwner = await withTenant(asUser(a, a.users.owner), (tx) =>
      tx
        .update(alertPreferences)
        .set({ emailKinds: [] })
        .where(eq(alertPreferences.id, row.id))
        .returning({ id: alertPreferences.id }),
    );
    expect(byOwner).toEqual([]);
    expect(
      await withTenant(a.ctx, (tx) =>
        tx.select({ id: alertPreferences.id }).from(alertPreferences),
      ),
    ).toEqual([{ id: row.id }]);
    expect(await withTenant(b.ctx, (tx) => tx.select().from(alertPreferences))).toEqual([]);
    expect(
      await failure(
        withTenant(asUser(a, a.users.approver), (tx) =>
          tx
            .update(alertPreferences)
            .set({ emailKinds: ['run_failed'] })
            .where(eq(alertPreferences.id, row.id)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(asUser(a, a.users.approver), (tx) =>
          tx.delete(alertPreferences).where(eq(alertPreferences.id, row.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('lets only the member add a device; the organisation reads, records and removes it', async () => {
    const own = deviceRow(a, a.users.viewer, 1);
    expect(
      await failure(
        withTenant(asUser(a, a.users.owner), (tx) => tx.insert(pushSubscriptions).values(own)),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    await withTenant(asUser(a, a.users.viewer), (tx) => tx.insert(pushSubscriptions).values(own));
    expect(
      await failure(
        withTenant(asUser(a, a.users.viewer), (tx) =>
          tx.insert(pushSubscriptions).values({ ...deviceRow(a, a.users.viewer, 1) }),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    expect(await withTenant(b.ctx, (tx) => tx.select().from(pushSubscriptions))).toEqual([]);
    // The worker (a machine context) records deliveries; the endpoint never changes.
    await withTenant(a.ctx, (tx) =>
      tx
        .update(pushSubscriptions)
        .set({ lastDeliveredAt: NOW.toISOString(), lastError: null })
        .where(eq(pushSubscriptions.id, own.id)),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(pushSubscriptions)
            .set({ endpointHash: HASH(2) })
            .where(eq(pushSubscriptions.id, own.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(asUser(a, a.users.viewer), (tx) =>
          tx
            .insert(pushSubscriptions)
            .values({ ...deviceRow(a, a.users.viewer, 3), deviceLabel: '' }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    const removedByB = await withTenant(b.ctx, (tx) =>
      tx
        .delete(pushSubscriptions)
        .where(eq(pushSubscriptions.id, own.id))
        .returning({ id: pushSubscriptions.id }),
    );
    expect(removedByB).toEqual([]);
    await withTenant(a.ctx, (tx) =>
      tx.delete(pushSubscriptions).where(eq(pushSubscriptions.id, own.id)),
    );
  });

  it('finds active covers by the organisation’s day', async () => {
    const t = await seedTenant('charlie', 'Pacific/Auckland');
    // Auckland is already on 9 Dec at NOW.
    await withTenant(t.ctx, async (tx) => {
      await tx.insert(memberCovers).values([
        coverRow(t, { startsOn: '2026-12-09', endsOn: '2026-12-09' }),
        coverRow(t, {
          userId: t.users.owner,
          coverUserId: t.users.approver2,
          startsOn: '2026-12-01',
          endsOn: '2026-12-08',
        }),
        coverRow(t, {
          userId: t.users.approver,
          coverUserId: t.users.viewer,
          startsOn: '2026-12-01',
          endsOn: '2026-12-31',
        }),
      ]);
    });
    const covers = await withTenant(t.ctx, (tx) =>
      activeCoversOf(tx, t.orgId, [t.users.admin, t.users.owner, t.users.approver], NOW),
    );
    // The owner's cover ended yesterday (Auckland); a viewer is never a cover.
    expect(covers).toEqual([{ userId: t.users.admin, coverUserId: t.users.approver }]);
  });

  it('tells an away member’s cover, and queues email and browser alerts for who wants them', async () => {
    const t = await seedTenant('delta');
    const queue = recordingQueue();
    await withTenant(t.ctx, async (tx) => {
      await tx.insert(memberCovers).values(coverRow(t));
      await tx.insert(memberCovers).values(
        coverRow(t, {
          userId: t.users.owner,
          coverUserId: t.users.approver2,
          endedAt: NOW.toISOString(),
        }),
      );
    });
    await withTenant(asUser(t, t.users.approver), (tx) =>
      tx.insert(alertPreferences).values({
        id: newId('alp'),
        orgId: t.orgId,
        userId: t.users.approver,
        emailKinds: ['approval_needed', 'approval_delegated'],
        pushKinds: ['approval_delegated'],
      }),
    );
    await withTenant(asUser(t, t.users.admin), (tx) =>
      tx
        .insert(pushSubscriptions)
        .values([deviceRow(t, t.users.admin, 7), deviceRow(t, t.users.admin, 8)]),
    );
    const approvalId = newId('apr');
    const notifier = createNotifier([alertsChannel(queue)]);
    const notice = {
      kind: 'approval_needed',
      approvalId,
      title: 'Refund £40',
      flowName: 'Refunds',
      role: 'admin',
      test: false,
    } as const;
    const raised = await withTenant(t.ctx, (tx) =>
      notifier.notify(tx, t.ctx, { workspaceId: t.workspaceId, now: NOW, notice }),
    );
    // Admin approvals reach owner and admin, and the admin's cover (an approver).
    expect(raised.map((r) => r.userId).sort()).toEqual(
      [t.users.owner, t.users.admin, t.users.approver].sort(),
    );
    const base = {
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      kind: 'approval_needed',
      approvalId,
    };
    expect(queue.sent).toEqual(
      expect.arrayContaining([
        { queue: QUEUE_NAMES.notificationEmail, data: { ...base, userId: t.users.approver } },
      ]),
    );
    // Push by default for everyone with a device (the admin's two); the approver wants none here.
    const pushes = queue.sent.filter((s) => s.queue === QUEUE_NAMES.notificationPush);
    expect(pushes.map((s) => (s.data as { userId: string }).userId)).toEqual([
      t.users.admin,
      t.users.admin,
    ]);
    expect(queue.sent.filter((s) => s.queue === QUEUE_NAMES.notificationEmail)).toHaveLength(1);

    // A repeat while unread is coalesced: no second email or push.
    queue.sent.length = 0;
    await withTenant(t.ctx, (tx) =>
      notifier.notify(tx, t.ctx, { workspaceId: t.workspaceId, now: NOW, notice }),
    );
    expect(queue.sent).toEqual([]);

    // A delegation reaches the delegate (and their cover) only.
    const delegated = await withTenant(t.ctx, (tx) =>
      notifier.notify(tx, t.ctx, {
        workspaceId: t.workspaceId,
        now: NOW,
        notice: {
          kind: 'approval_delegated',
          approvalId,
          title: 'Refund £40',
          flowName: 'Refunds',
          toUserId: t.users.admin,
          byName: 'Delta owner',
          test: false,
        },
      }),
    );
    expect(delegated.map((r) => r.userId).sort()).toEqual([t.users.admin, t.users.approver].sort());
    expect(
      queue.sent.map((s) => [
        s.queue,
        (s.data as { userId: string }).userId,
        (s.data as { kind: string }).kind,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [QUEUE_NAMES.notificationEmail, t.users.approver, 'approval_delegated'],
        [QUEUE_NAMES.notificationPush, t.users.admin, 'approval_delegated'],
      ]),
    );
    const rows = await withTenant(asUser(t, t.users.approver), (tx) =>
      tx
        .select({ kind: notifications.kind, href: notifications.href })
        .from(notifications)
        .where(eq(notifications.kind, 'approval_delegated')),
    );
    expect(rows).toEqual([
      { kind: 'approval_delegated', href: `approvals?approval=${approvalId}` },
    ]);
  });

  it('raises nothing for a delegation to someone who is not an active member', async () => {
    const queue = recordingQueue();
    const raised = await withTenant(a.ctx, (tx) =>
      createNotifier([alertsChannel(queue)]).notify(tx, a.ctx, {
        workspaceId: a.workspaceId,
        now: NOW,
        notice: {
          kind: 'approval_delegated',
          approvalId: newId('apr'),
          title: 'Refund',
          flowName: 'Refunds',
          toUserId: b.users.admin,
          byName: 'Acme owner',
          test: false,
        },
      }),
    );
    expect(raised).toEqual([]);
    expect(queue.sent).toEqual([]);
  });
});
