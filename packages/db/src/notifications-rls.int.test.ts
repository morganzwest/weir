// notifications and the notifier (SPEC FR-122, §10, SEC-01, D-29, D-32, D-133): per-member
// isolation inside the tenant, grants, check constraints, recipients by role, coalescing of unread
// repeats, test notices, extra channels and the per-member wake-ups. Runs against the real
// infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type UserId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import {
  createNotifier,
  defaultNotifier,
  type NotificationChannel,
  notificationWake,
  type RaisedNotification,
} from './notifications';
import { members, notifications, organisations, users, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Notification tables test' };
const NOW = new Date('2026-12-05T10:00:00.000Z');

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
const FOREIGN_KEY_VIOLATION = '23503';

type Role = 'owner' | 'admin' | 'builder' | 'approver' | 'viewer';

interface Tenant {
  orgId: OrgId;
  workspaceIds: [WorkspaceId, WorkspaceId];
  /** Machine context: no member (the engine, an API key). */
  ctx: TenantCtx;
  users: Record<Role | 'suspended', UserId>;
}

const asUser = (tenant: Tenant, userId: UserId, workspaceIds?: WorkspaceId[]): TenantCtx => ({
  orgId: tenant.orgId,
  workspaceIds: workspaceIds ?? tenant.workspaceIds,
  userId,
  actor,
});

async function seedTenant(name: string): Promise<Tenant> {
  const orgId = newId('org');
  const workspaceIds: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  const ctx: TenantCtx = { orgId, workspaceIds, actor };
  const roles: (Role | 'suspended')[] = [
    'owner',
    'admin',
    'builder',
    'approver',
    'viewer',
    'suspended',
  ];
  const ids = Object.fromEntries(roles.map((role) => [role, newId('usr')])) as Tenant['users'];
  await withTenant(ctx, async (tx) => {
    for (const role of roles) {
      await tx
        .insert(users)
        .values({ id: ids[role], name: `${name} ${role}`, email: `${role}@${name}-${orgId}.test` });
    }
    await tx.insert(organisations).values({ id: orgId, name, slug: `${name}-${orgId}` });
    for (const [i, id] of workspaceIds.entries())
      await tx.insert(workspaces).values({ id, orgId, name: `Workspace ${i + 1}` });
    for (const role of roles) {
      await tx.insert(members).values({
        id: newId('mem'),
        orgId,
        userId: ids[role],
        role: role === 'suspended' ? 'admin' : role,
        status: role === 'suspended' ? 'suspended' : 'active',
      });
    }
  });
  return { orgId, workspaceIds, ctx, users: ids };
}

const runFailed = (runId = newId('run'), test = false) =>
  ({ kind: 'run_failed', runId, flowName: 'Early check-in', error: 'HTTP 503', test }) as const;

async function mine(ctx: TenantCtx) {
  return withTenant(ctx, (tx) =>
    tx
      .select({
        id: notifications.id,
        kind: notifications.kind,
        title: notifications.title,
        href: notifications.href,
        readAt: notifications.readAt,
        workspaceId: notifications.workspaceId,
        userId: notifications.userId,
      })
      .from(notifications),
  );
}

describe('notification tables and the notifier', () => {
  let pg: TestPostgres;
  let a: Tenant;
  let b: Tenant;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    a = await seedTenant('acme');
    b = await seedTenant('bravo');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('raises run failed for active owners, admins and builders only, as a machine context', async () => {
    const runId = newId('run');
    const raised = await withTenant(a.ctx, (tx) =>
      defaultNotifier.notify(tx, a.ctx, {
        workspaceId: a.workspaceIds[0],
        now: NOW,
        notice: runFailed(runId),
      }),
    );
    expect(raised.map((r) => r.userId).sort()).toEqual(
      [a.users.owner, a.users.admin, a.users.builder].sort(),
    );
    const owner = await mine(asUser(a, a.users.owner));
    expect(owner).toEqual([
      {
        id: expect.stringMatching(/^ntf_/),
        kind: 'run_failed',
        title: 'Run failed: Early check-in',
        href: `runs/${runId}`,
        readAt: null,
        workspaceId: a.workspaceIds[0],
        userId: a.users.owner,
      },
    ]);
    expect(await mine(asUser(a, a.users.viewer))).toEqual([]);
    expect(await mine(asUser(a, a.users.approver))).toEqual([]);
    expect(await mine(asUser(a, a.users.suspended))).toEqual([]);
  });

  it('shows a member only their own notifications of the workspaces in context', async () => {
    await withTenant(b.ctx, (tx) =>
      defaultNotifier.notify(tx, b.ctx, {
        workspaceId: b.workspaceIds[1],
        now: NOW,
        notice: runFailed(),
      }),
    );
    // Machine contexts and other tenants see nothing.
    expect(await mine(a.ctx)).toEqual([]);
    expect(await mine(asUser(b, b.users.owner, [b.workspaceIds[0]]))).toEqual([]);
    expect(await mine(asUser(b, b.users.owner))).toHaveLength(1);
    // A's owner, even naming B's workspace, sees none of B's rows.
    expect(
      (await mine({ ...asUser(a, a.users.owner), workspaceIds: [...b.workspaceIds] })).length,
    ).toBe(0);
  });

  it('lets only the recipient mark a notification read, and only read_at', async () => {
    const [row] = await mine(asUser(a, a.users.admin));
    if (!row) throw new Error('expected a notification');
    const byOwner = await withTenant(asUser(a, a.users.owner), (tx) =>
      tx
        .update(notifications)
        .set({ readAt: NOW.toISOString() })
        .where(eq(notifications.id, row.id))
        .returning({ id: notifications.id }),
    );
    expect(byOwner).toEqual([]);
    const byAdmin = await withTenant(asUser(a, a.users.admin), (tx) =>
      tx
        .update(notifications)
        .set({ readAt: NOW.toISOString() })
        .where(eq(notifications.id, row.id))
        .returning({ id: notifications.id }),
    );
    expect(byAdmin).toEqual([{ id: row.id }]);
    expect(
      await failure(
        withTenant(asUser(a, a.users.admin), (tx) =>
          tx.update(notifications).set({ title: 'Changed' }).where(eq(notifications.id, row.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(asUser(a, a.users.admin), (tx) =>
          tx.delete(notifications).where(eq(notifications.id, row.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('refuses rows for another tenant, a non-member, or with an unsafe link', async () => {
    const row = (patch: Partial<typeof notifications.$inferInsert> = {}) => ({
      id: newId('ntf'),
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      userId: a.users.owner,
      kind: 'run_failed' as const,
      title: 'Run failed: X',
      body: 'Boom',
      href: `runs/${newId('run')}`,
      subjectId: 'run_x',
      dedupeKey: `run_failed:${newId('run')}`,
      ...patch,
    });
    expect(await failure(withTenant(b.ctx, (tx) => tx.insert(notifications).values(row())))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(notifications).values(row({ userId: b.users.owner }))),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(notifications).values(row({ href: 'https://evil.example/runs/run_x' })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(notifications).values(row({ kind: 'other' as never }))),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('coalesces an unread repeat and raises it again once read (D-133)', async () => {
    const block = (eventId = newId('evt')) =>
      ({
        kind: 'event_blocked',
        eventId,
        eventName: 'guest.refund.requested',
        reason: 'Rate limit reached: 60 events per minute',
        check: 'Rate limit',
        test: false,
      }) as const;
    const ws = a.workspaceIds[1];
    const raise = () =>
      withTenant(a.ctx, (tx) =>
        defaultNotifier.notify(tx, a.ctx, { workspaceId: ws, now: NOW, notice: block() }),
      );
    await raise();
    await raise();
    const owner = asUser(a, a.users.owner, [ws]);
    const blocked = (await mine(owner)).filter((r) => r.kind === 'event_blocked');
    expect(blocked).toHaveLength(1);
    // Builders do not receive blocks.
    expect(
      (await mine(asUser(a, a.users.builder, [ws]))).filter((r) => r.kind === 'event_blocked'),
    ).toEqual([]);
    await withTenant(owner, (tx) =>
      tx
        .update(notifications)
        .set({ readAt: NOW.toISOString() })
        .where(eq(notifications.userId, a.users.owner)),
    );
    await raise();
    expect((await mine(owner)).filter((r) => r.kind === 'event_blocked')).toHaveLength(2);
  });

  it('narrows approval needed to the roles that may decide it', async () => {
    const ws = a.workspaceIds[0];
    const notice = (role: 'approver' | 'admin' | 'owner') =>
      ({
        kind: 'approval_needed',
        approvalId: newId('apr'),
        title: 'Refund £420',
        flowName: 'Refunds',
        role,
        test: false,
      }) as const;
    const recipients = async (role: 'approver' | 'admin' | 'owner') =>
      (
        await withTenant(a.ctx, (tx) =>
          defaultNotifier.notify(tx, a.ctx, { workspaceId: ws, now: NOW, notice: notice(role) }),
        )
      )
        .map((r) => r.userId)
        .sort();
    expect(await recipients('approver')).toEqual(
      [a.users.owner, a.users.admin, a.users.approver].sort(),
    );
    expect(await recipients('admin')).toEqual([a.users.owner, a.users.admin].sort());
    expect(await recipients('owner')).toEqual([a.users.owner]);
  });

  it('raises nothing for test notices or outside the transaction workspace', async () => {
    const raised = await withTenant(a.ctx, (tx) =>
      defaultNotifier.notify(tx, a.ctx, {
        workspaceId: a.workspaceIds[0],
        now: NOW,
        notice: runFailed(newId('run'), true),
      }),
    );
    expect(raised).toEqual([]);
    const narrow: TenantCtx = { ...a.ctx, workspaceIds: [a.workspaceIds[0]] };
    await expect(
      withTenant(narrow, (tx) =>
        defaultNotifier.notify(tx, narrow, {
          workspaceId: a.workspaceIds[1],
          now: NOW,
          notice: runFailed(),
        }),
      ),
    ).rejects.toThrow('inside its own workspace');
  });

  it('hands the stored rows to extra channels in the same transaction', async () => {
    const seen: RaisedNotification[] = [];
    const email: NotificationChannel = {
      name: 'email',
      async deliver(_tx, _tenant, raised) {
        seen.push(...raised);
      },
    };
    const runId = newId('run');
    await withTenant(a.ctx, (tx) =>
      createNotifier([email]).notify(tx, a.ctx, {
        workspaceId: a.workspaceIds[0],
        now: NOW,
        notice: runFailed(runId),
      }),
    );
    expect(seen.map((r) => r.userId).sort()).toEqual(
      [a.users.owner, a.users.admin, a.users.builder].sort(),
    );
    const owner = await mine(asUser(a, a.users.owner, [a.workspaceIds[0]]));
    expect(owner.some((r) => r.href === `runs/${runId}`)).toBe(true);
  });

  it('wakes each recipient’s live streams on commit', async () => {
    const { Client } = await import('pg');
    const client = new Client({ connectionString: pg.appUrl });
    await client.connect();
    const payloads: string[] = [];
    client.on('notification', (msg) => {
      if (msg.channel === `ws:${a.workspaceIds[0]}`) payloads.push(msg.payload ?? '');
    });
    await client.query(`listen "ws:${a.workspaceIds[0]}"`);
    try {
      await withTenant(a.ctx, (tx) =>
        defaultNotifier.notify(tx, a.ctx, {
          workspaceId: a.workspaceIds[0],
          now: NOW,
          notice: runFailed(),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(payloads.sort()).toEqual(
        [a.users.owner, a.users.admin, a.users.builder].map(notificationWake).sort(),
      );
    } finally {
      await client.end();
    }
  });

  it('wakes only the recipients whose row was stored, not those coalesced (D-133)', async () => {
    const ws = a.workspaceIds[0];
    const { Client } = await import('pg');
    const client = new Client({ connectionString: pg.appUrl });
    await client.connect();
    const payloads: string[] = [];
    client.on('notification', (msg) => {
      if (msg.channel === `ws:${ws}`) payloads.push(msg.payload ?? '');
    });
    await client.query(`listen "ws:${ws}"`);
    const notice = runFailed();
    const raise = () =>
      withTenant(a.ctx, (tx) =>
        defaultNotifier.notify(tx, a.ctx, { workspaceId: ws, now: NOW, notice }),
      );
    try {
      await raise();
      // The admin reads theirs; the repeat is stored (and wakes) only for the admin.
      await withTenant(asUser(a, a.users.admin, [ws]), (tx) =>
        tx
          .update(notifications)
          .set({ readAt: NOW.toISOString() })
          .where(eq(notifications.href, `runs/${notice.runId}`)),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      payloads.length = 0;
      await raise();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(payloads).toEqual([notificationWake(a.users.admin)]);
      payloads.length = 0;
      await raise();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(payloads).toEqual([]);
    } finally {
      await client.end();
    }
  });
});
