// setup_guides (R4, D-210): per-member isolation inside the tenant, cross-tenant isolation, grants
// and the step check. Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type UserId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { members, organisations, setupGuides, users, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Setup guide table test' };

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
const RLS_VIOLATION = '42501';
const FOREIGN_KEY_VIOLATION = '23503';

interface Tenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  owner: UserId;
  builder: UserId;
}

const as = (tenant: Tenant, userId: UserId): TenantCtx => ({
  orgId: tenant.orgId,
  workspaceIds: [tenant.workspaceId],
  userId,
  actor,
});

async function seedTenant(name: string): Promise<Tenant> {
  const orgId = newId('org');
  const workspaceId = newId('ws');
  const owner = newId('usr');
  const builder = newId('usr');
  await withTenant({ orgId, workspaceIds: [workspaceId], actor }, async (tx) => {
    for (const [id, role] of [
      [owner, 'owner'],
      [builder, 'builder'],
    ] as const) {
      await tx.insert(users).values({ id, name: `${name} ${role}`, email: `${role}@${name}.test` });
    }
    await tx.insert(organisations).values({ id: orgId, name, slug: `${name}-${orgId}` });
    await tx.insert(workspaces).values({ id: workspaceId, orgId, name: 'Production' });
    for (const [userId, role] of [
      [owner, 'owner'],
      [builder, 'builder'],
    ] as const) {
      await tx.insert(members).values({ id: newId('mem'), orgId, userId, role, status: 'active' });
    }
  });
  return { orgId, workspaceId, owner, builder };
}

const rows = (ctx: TenantCtx) =>
  withTenant(ctx, (tx) =>
    tx.select({ userId: setupGuides.userId, skipped: setupGuides.skippedSteps }).from(setupGuides),
  );

describe('setup_guides', () => {
  let pg: TestPostgres;
  let a: Tenant;
  let b: Tenant;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    a = await seedTenant('acme');
    b = await seedTenant('bravo');
    for (const t of [a, b]) {
      for (const userId of [t.owner, t.builder]) {
        await withTenant(as(t, userId), (tx) =>
          tx.insert(setupGuides).values({ orgId: t.orgId, userId, skippedSteps: ['systems'] }),
        );
      }
    }
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a member only their own row in their own organisation', async () => {
    expect(await rows(as(a, a.owner))).toEqual([{ userId: a.owner, skipped: ['systems'] }]);
    expect(await rows(as(b, b.builder))).toEqual([{ userId: b.builder, skipped: ['systems'] }]);
    // A machine context (no member) sees nothing.
    expect(await rows({ orgId: a.orgId, workspaceIds: [a.workspaceId], actor })).toEqual([]);
  });

  it('lets nobody update another member or another tenant', async () => {
    await withTenant(as(a, a.owner), (tx) =>
      tx
        .update(setupGuides)
        .set({ skippedSteps: ['team'] })
        .where(eq(setupGuides.userId, a.builder)),
    );
    await withTenant(as(a, a.owner), (tx) =>
      tx
        .update(setupGuides)
        .set({ skippedSteps: ['team'] })
        .where(eq(setupGuides.orgId, b.orgId)),
    );
    expect(await rows(as(a, a.builder))).toEqual([{ userId: a.builder, skipped: ['systems'] }]);
    expect(await rows(as(b, b.owner))).toEqual([{ userId: b.owner, skipped: ['systems'] }]);
  });

  it('refuses inserts for another member or another tenant', async () => {
    const stranger = newId('usr');
    expect(
      await failure(
        withTenant(as(a, stranger), (tx) =>
          tx.insert(setupGuides).values({ orgId: a.orgId, userId: a.owner }),
        ),
      ),
    ).toBe(RLS_VIOLATION);
    expect(
      await failure(
        withTenant(as(a, a.owner), (tx) =>
          tx.insert(setupGuides).values({ orgId: b.orgId, userId: a.owner }),
        ),
      ),
    ).toBe(RLS_VIOLATION);
    // Not a member: the member foreign key holds even when the policy matches.
    expect(
      await failure(
        withTenant(as(a, stranger), (tx) =>
          tx.insert(setupGuides).values({ orgId: a.orgId, userId: stranger }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('accepts only known steps and never deletes or rekeys through the app role', async () => {
    expect(
      await failure(
        withTenant(as(a, a.owner), (tx) =>
          tx
            .update(setupGuides)
            .set({ skippedSteps: ['dance'] })
            .where(eq(setupGuides.userId, a.owner)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(as(a, a.owner), (tx) =>
          tx.delete(setupGuides).where(eq(setupGuides.userId, a.owner)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(as(a, a.owner), (tx) =>
          tx.execute(sql`update setup_guides set user_id = ${a.builder}`),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });
});
