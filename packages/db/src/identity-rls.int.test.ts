// Tenant isolation for members and invitations, user-scoped reads for the switcher, and the
// identity tables Better Auth reaches without tenant settings (SEC-01, FR-01, FR-03, D-81).

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  hitThrottle,
  peekThrottle,
  pruneThrottles,
  releaseThrottle,
  resetThrottle,
} from './auth-store';
import { appDatabase, closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type UserId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { invitations, members, organisations, users, workspaces } from './schema';
import { type TenantCtx, withTenant, withUser } from './tenant';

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

interface Tenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  ownerId: UserId;
  ctx: TenantCtx;
}

const actor = { kind: 'system', id: 'test', label: 'Identity RLS test' };

async function seedTenant(slug: string, ownerId: UserId): Promise<Tenant> {
  const orgId = newId('org');
  const workspaceId = newId('ws');
  const ctx: TenantCtx = { orgId, workspaceIds: [workspaceId], userId: ownerId, actor };
  await withTenant(ctx, async (tx) => {
    await tx.insert(organisations).values({ id: orgId, name: slug, slug });
    await tx.insert(workspaces).values({ id: workspaceId, orgId, name: 'Production' });
    await tx
      .update(organisations)
      .set({ primaryWorkspaceId: workspaceId })
      .where(eq(organisations.id, orgId));
    await tx
      .insert(members)
      .values({ id: newId('mem'), orgId, userId: ownerId, role: 'owner', status: 'active' });
    await tx.insert(invitations).values({
      id: newId('inv'),
      orgId,
      email: `invitee@${slug}.test`,
      role: 'builder',
      inviterId: ownerId,
      expiresAt: '2030-01-01T00:00:00.000Z',
    });
  });
  return { orgId, workspaceId, ownerId, ctx };
}

async function seedUser(email: string): Promise<UserId> {
  const id = newId('usr');
  // users has no RLS: any transaction may write it; withTenant is used for realism.
  await withTenant({ orgId: newId('org'), workspaceIds: [], userId: id, actor }, async (tx) => {
    await tx.insert(users).values({ id, name: email, email });
  });
  return id;
}

describe('identity tables and membership RLS', () => {
  let pg: TestPostgres;
  let a: Tenant;
  let b: Tenant;
  let sharedUser: UserId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    const ownerA = await seedUser('owner-a@acme.test');
    const ownerB = await seedUser('owner-b@bravo.test');
    sharedUser = await seedUser('consultant@example.test');
    a = await seedTenant('acme', ownerA);
    b = await seedTenant('bravo', ownerB);
    // The consultant belongs to both organisations; suspended in bravo.
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(members)
        .values({ id: newId('mem'), orgId: a.orgId, userId: sharedUser, role: 'viewer' }),
    );
    await withTenant(b.ctx, (tx) =>
      tx.insert(members).values({
        id: newId('mem'),
        orgId: b.orgId,
        userId: sharedUser,
        role: 'builder',
        status: 'suspended',
      }),
    );
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only its own members and invitations', async () => {
    const rows = await withTenant(a.ctx, async (tx) => ({
      members: await tx.select().from(members),
      invitations: await tx.select().from(invitations),
    }));
    expect(rows.members.map((m) => m.orgId)).toEqual([a.orgId, a.orgId]);
    expect(rows.invitations.map((i) => i.orgId)).toEqual([a.orgId]);
  });

  it('hides another tenant’s memberships even from a user who belongs to both', async () => {
    const ctx = { ...a.ctx, userId: sharedUser };
    const visible = await withTenant(ctx, (tx) =>
      tx.select().from(members).where(eq(members.userId, sharedUser)),
    );
    expect(visible.map((m) => m.orgId)).toEqual([a.orgId]);
  });

  it('refuses to write members or invitations into another tenant', async () => {
    const code = await failure(
      withTenant(a.ctx, (tx) =>
        tx
          .insert(members)
          .values({ id: newId('mem'), orgId: b.orgId, userId: sharedUser, role: 'owner' }),
      ),
    );
    expect(code).toBe('42501');
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(invitations)
        .set({ status: 'canceled' })
        .where(eq(invitations.orgId, b.orgId))
        .returning(),
    );
    expect(updated).toEqual([]);
  });

  it('lets a user read their own memberships and active organisations, nothing else', async () => {
    const seen = await withUser({ userId: sharedUser, actor }, async (tx) => ({
      members: await tx.select().from(members),
      organisations: await tx.select({ id: organisations.id }).from(organisations),
      workspaces: await tx.select().from(workspaces),
      invitations: await tx.select().from(invitations),
    }));
    expect(seen.members.map((m) => m.orgId).sort()).toEqual([a.orgId, b.orgId].sort());
    // Suspended in bravo: the organisation itself stays hidden.
    expect(seen.organisations.map((o) => o.id)).toEqual([a.orgId]);
    expect(seen.workspaces).toEqual([]);
    expect(seen.invitations).toEqual([]);
  });

  it('gives user context no write access to memberships', async () => {
    const code = await failure(
      withUser({ userId: sharedUser, actor }, (tx) =>
        tx
          .insert(members)
          .values({ id: newId('mem'), orgId: a.orgId, userId: sharedUser, role: 'owner' }),
      ),
    );
    expect(code).toBe('42501');
  });

  it('shows nothing tenant-scoped without any settings (the Better Auth connection)', async () => {
    const db = await appDatabase();
    const counts = await db.execute<{ orgs: number; members: number; invitations: number }>(sql`
      select (select count(*) from organisations)::int as orgs,
             (select count(*) from members)::int as members,
             (select count(*) from invitations)::int as invitations`);
    expect(counts.rows[0]).toEqual({ orgs: 0, members: 0, invitations: 0 });
    const userCount = await db.execute<{ n: number }>(sql`select count(*)::int as n from users`);
    expect(userCount.rows[0]?.n).toBe(3);
  });

  it('keeps the primary workspace inside its organisation and undeletable', async () => {
    const foreign = await failure(
      withTenant(a.ctx, (tx) =>
        tx
          .update(organisations)
          .set({ primaryWorkspaceId: b.workspaceId })
          .where(eq(organisations.id, a.orgId)),
      ),
    );
    expect(foreign).toBe('23503');
    const deleted = await failure(
      withTenant(a.ctx, (tx) => tx.delete(workspaces).where(eq(workspaces.id, a.workspaceId))),
    );
    expect(deleted).toBe('23503');
  });

  it('enforces the D-01 region, D-42 plan and lower-case email checks', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(organisations).set({ region: 'us' }).where(eq(organisations.id, a.orgId)),
        ),
      ),
    ).toBe('23514');
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(organisations).set({ plan: 'free' }).where(eq(organisations.id, a.orgId)),
        ),
      ),
    ).toBe('23514');
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(users).values({ id: newId('usr'), name: 'X', email: 'Upper@Case.test' }),
        ),
      ),
    ).toBe('23514');
  });

  it('returns ISO 8601 UTC timestamps for tenant tables (D-58)', async () => {
    const [org] = await withTenant(a.ctx, (tx) => tx.select().from(organisations));
    expect(org?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('counts throttle attempts atomically in fixed windows', async () => {
    const key = `test:${newId('usr')}`;
    const counts = await Promise.all(Array.from({ length: 10 }, () => hitThrottle(key, 60)));
    expect(counts.map((c) => c.count).sort((x, y) => x - y)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(await peekThrottle(key, 60)).toBe(10);
    // A zero-second window has always expired: the next hit starts a new window.
    expect((await hitThrottle(key, 0)).count).toBe(1);
    await resetThrottle(key);
    expect(await peekThrottle(key, 60)).toBe(0);
    await hitThrottle(key, 60);
    expect(await pruneThrottles(0)).toBeGreaterThanOrEqual(1);
  });

  it('releases throttle attempts atomically, never below zero', async () => {
    const key = `test:${newId('usr')}`;
    await Promise.all(Array.from({ length: 10 }, () => hitThrottle(key, 60)));
    await Promise.all(Array.from({ length: 4 }, () => releaseThrottle(key, 60)));
    expect(await peekThrottle(key, 60)).toBe(6);
    await Promise.all(Array.from({ length: 10 }, () => releaseThrottle(key, 60)));
    expect(await peekThrottle(key, 60)).toBe(0);
    // An ended window is left alone; the next hit starts a new one.
    await hitThrottle(key, 60);
    await releaseThrottle(key, 0);
    expect(await peekThrottle(key, 60)).toBe(1);
    // Unknown keys are a no-op.
    await releaseThrottle(`test:${newId('usr')}`, 60);
  });
});
