// The bell's read side (SPEC FR-122; D-29, D-133) against the real infra/postgres image, roles and
// migrations: the member's newest twelve in the workspace with the unread count, marking one read
// (never someone else's), "Mark all read" for this member and workspace only, and wake-ups.

import {
  closeDatabase,
  configureDatabase,
  defaultNotifier,
  newId,
  type OrgId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { NotFound, ValidationFailed } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  getNotificationMenu,
  markAllNotificationsRead,
  markNotificationRead,
  type NotificationReader,
} from './bell';

const actor = { kind: 'system', id: 'test', label: 'Bell test' };
let pg: TestPostgres;

interface Org {
  orgId: OrgId;
  ws: [WorkspaceId, WorkspaceId];
  owner: UserId;
  admin: UserId;
  machine: TenantCtx;
}

async function makeOrg(name: string): Promise<Org> {
  const orgId = newId('org');
  const ws: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  const owner = newId('usr');
  const admin = newId('usr');
  const machine: TenantCtx = { orgId, workspaceIds: ws, actor };
  await withTenant(machine, async (tx) => {
    await tx.insert(schema.organisations).values({ id: orgId, name, slug: `${name}-${orgId}` });
    for (const id of ws)
      await tx.insert(schema.workspaces).values({ id, orgId, name: 'Production' });
    for (const [role, id] of [
      ['owner', owner],
      ['admin', admin],
    ] as const) {
      await tx.insert(schema.users).values({ id, name: role, email: `${role}@${orgId}.test` });
      await tx.insert(schema.members).values({ id: newId('mem'), orgId, userId: id, role });
    }
  });
  return { orgId, ws, owner, admin, machine };
}

const reader = (org: Org, userId: UserId | undefined, ws = org.ws[0]): NotificationReader => ({
  tenant: {
    orgId: org.orgId,
    workspaceIds: [ws],
    ...(userId ? { userId } : {}),
    actor: { kind: 'human', id: userId ?? 'x', label: 'Member' },
  },
  workspace: { id: ws },
});

async function raiseFailures(org: Org, ws: WorkspaceId, count: number, startMinute = 0) {
  for (let i = 0; i < count; i += 1) {
    await withTenant(org.machine, (tx) =>
      defaultNotifier.notify(tx, org.machine, {
        workspaceId: ws,
        now: new Date(Date.UTC(2026, 11, 5, 10, startMinute + i)),
        notice: {
          kind: 'run_failed',
          runId: newId('run'),
          flowName: `Flow ${startMinute + i}`,
          error: 'HTTP 503',
          test: false,
        },
      }),
    );
  }
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('the bell (FR-122)', () => {
  it('shows the newest twelve of the member in this workspace and counts every unread one', async () => {
    const org = await makeOrg('menu');
    await raiseFailures(org, org.ws[0], 14);
    await raiseFailures(org, org.ws[1], 2, 30);
    const menu = await getNotificationMenu(reader(org, org.owner));
    expect(menu.unread).toBe(14);
    expect(menu.items).toHaveLength(12);
    expect(menu.items[0]).toMatchObject({
      kind: 'run_failed',
      title: 'Run failed: Flow 13',
      body: 'HTTP 503',
      href: expect.stringMatching(/^runs\/run_/),
      createdAt: '2026-12-05T10:13:00.000Z',
      readAt: null,
    });
    expect(menu.items.map((i) => i.title).at(-1)).toBe('Run failed: Flow 2');
    expect((await getNotificationMenu(reader(org, org.owner, org.ws[1]))).unread).toBe(2);
  });

  it('marks one read for its member only', async () => {
    const org = await makeOrg('one');
    await raiseFailures(org, org.ws[0], 2);
    const owner = reader(org, org.owner);
    const [first] = (await getNotificationMenu(owner)).items;
    if (!first) throw new Error('expected a notification');
    const adminItems = (await getNotificationMenu(reader(org, org.admin))).items;
    const adminFirst = adminItems[0];
    if (!adminFirst) throw new Error('expected a notification');

    // Someone else's notification, or one of another tenant, is not found.
    await expect(markNotificationRead(owner, { id: adminFirst.id })).rejects.toBeInstanceOf(
      NotFound,
    );
    await expect(markNotificationRead(owner, { id: 'run_x' })).rejects.toBeInstanceOf(
      ValidationFailed,
    );

    const now = new Date('2026-12-05T11:00:00.000Z');
    await markNotificationRead(owner, { id: first.id }, now);
    await markNotificationRead(owner, { id: first.id }, new Date('2026-12-05T12:00:00.000Z'));
    const after = await getNotificationMenu(owner);
    expect(after.unread).toBe(1);
    expect(after.items.find((i) => i.id === first.id)?.readAt).toBe(now.toISOString());
    expect((await getNotificationMenu(reader(org, org.admin))).unread).toBe(2);
  });

  it('marks all read for this member and workspace only', async () => {
    const org = await makeOrg('all');
    await raiseFailures(org, org.ws[0], 3);
    await raiseFailures(org, org.ws[1], 1, 30);
    expect(await markAllNotificationsRead(reader(org, org.owner))).toEqual({ marked: 3 });
    expect(await markAllNotificationsRead(reader(org, org.owner))).toEqual({ marked: 0 });
    expect((await getNotificationMenu(reader(org, org.owner))).unread).toBe(0);
    expect((await getNotificationMenu(reader(org, org.owner, org.ws[1]))).unread).toBe(1);
    expect((await getNotificationMenu(reader(org, org.admin))).unread).toBe(3);
  });

  it('wakes the member’s other tabs when something is marked read', async () => {
    const org = await makeOrg('wake');
    await raiseFailures(org, org.ws[0], 1);
    const marker = `listen-${newId('evt')}`;
    const session = pg.psql(
      `/* ${marker} */ LISTEN "ws:${org.ws[0]}"; COMMIT; SELECT pg_sleep(2);`,
      'postgres',
    );
    for (let i = 0; i < 50; i += 1) {
      const active = await pg.psql(
        `select count(*) from pg_stat_activity where query like '%${marker}%' and state = 'active' and pid <> pg_backend_pid()`,
      );
      if (active === '1') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 100));
    await markAllNotificationsRead(reader(org, org.owner));
    const output = await session;
    expect(output).toContain(`{"t":"notification","u":"${org.owner}"}`);
    expect(output).not.toContain(org.admin);
  });

  it('has nothing for a context without a member or outside its workspaces', async () => {
    const org = await makeOrg('machine');
    await expect(getNotificationMenu(reader(org, undefined))).rejects.toBeInstanceOf(NotFound);
    await expect(
      getNotificationMenu({ ...reader(org, org.owner), workspace: { id: org.ws[1] } }),
    ).rejects.toBeInstanceOf(NotFound);
    // RLS: even a raw count as the machine context sees no rows.
    await raiseFailures(org, org.ws[0], 1);
    const [row] = await withTenant(org.machine, (tx) =>
      tx
        .execute<{ n: number }>(sql`select count(*)::int as n from notifications`)
        .then((r) => r.rows),
    );
    expect(row?.n).toBe(0);
  });
});
