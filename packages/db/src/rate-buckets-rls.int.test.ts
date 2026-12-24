// rate_buckets and policies.source_rate_limit (SPEC FR-22 #5, FR-100, SEC-01, D-131): tenant
// isolation, grants and check constraints. Runs against the real infra/postgres image, roles and
// migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { organisations, policies, rateBuckets, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Rate buckets test' };
const NOW = '2026-12-05T10:00:00.000Z';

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

interface Tenant {
  orgId: OrgId;
  workspaceIds: [WorkspaceId, WorkspaceId];
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceIds: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  return { orgId, workspaceIds, ctx: { orgId, workspaceIds, actor } };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, workspaceId] of tenant.workspaceIds.entries()) {
      await tx
        .insert(workspaces)
        .values({ id: workspaceId, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
      await tx
        .insert(policies)
        .values({ id: newId('pol'), orgId: tenant.orgId, workspaceId: workspaceId });
    }
  });
}

const bucket = (
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof rateBuckets.$inferInsert> = {},
): typeof rateBuckets.$inferInsert => ({
  orgId: tenant.orgId,
  workspaceId,
  key: 'workspace',
  tokens: 599,
  refilledAt: NOW,
  ...patch,
});

describe('rate_buckets table (D-131)', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(rateBuckets)
        .values([bucket(a, a.workspaceIds[0]), bucket(a, a.workspaceIds[1], { tokens: 10 })]),
    );
    await withTenant(b.ctx, (tx) => tx.insert(rateBuckets).values(bucket(b, b.workspaceIds[0])));
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const rows = (ctx: TenantCtx) =>
    withTenant(ctx, (tx) =>
      tx.select({ ws: rateBuckets.workspaceId, tokens: rateBuckets.tokens }).from(rateBuckets),
    );

  it('shows a tenant only the buckets of its own workspaces', async () => {
    expect(await rows(b.ctx)).toEqual([{ ws: b.workspaceIds[0], tokens: 599 }]);
    expect(await rows(a1Only())).toEqual([{ ws: a.workspaceIds[0], tokens: 599 }]);
    expect(await rows(a.ctx)).toHaveLength(2);
  });

  it('refuses inserts into another tenant or a workspace outside the context', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(rateBuckets).values(bucket(b, b.workspaceIds[0], { key: 'workspace' })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) =>
          tx
            .insert(rateBuckets)
            .values(bucket(a, a.workspaceIds[1], { key: `agent:${newId('ag')}` })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it("cannot take another tenant's tokens", async () => {
    const touched = await withTenant(a.ctx, (tx) =>
      tx
        .update(rateBuckets)
        .set({ tokens: 0 })
        .where(eq(rateBuckets.workspaceId, b.workspaceIds[0]))
        .returning({ tokens: rateBuckets.tokens }),
    );
    expect(touched).toEqual([]);
    expect(await rows(b.ctx)).toEqual([{ ws: b.workspaceIds[0], tokens: 599 }]);
  });

  it('lets the app move tokens but never delete a bucket or change its key', async () => {
    const ws = a.workspaceIds[0];
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(rateBuckets).where(eq(rateBuckets.workspaceId, ws))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(rateBuckets)
            .set({ key: `agent:${newId('ag')}` })
            .where(eq(rateBuckets.workspaceId, ws)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const moved = await withTenant(a.ctx, (tx) =>
      tx
        .update(rateBuckets)
        .set({ tokens: sql`${rateBuckets.tokens} - 1`, refilledAt: NOW })
        .where(eq(rateBuckets.workspaceId, ws))
        .returning({ tokens: rateBuckets.tokens }),
    );
    expect(moved).toEqual([{ tokens: 598 }]);
  });

  it('checks keys, token counts and one bucket per key', async () => {
    const ws = a.workspaceIds[0];
    const bad = (patch: Partial<typeof rateBuckets.$inferInsert>) =>
      failure(withTenant(a.ctx, (tx) => tx.insert(rateBuckets).values(bucket(a, ws, patch))));
    expect(await bad({ key: 'human:usr_1' })).toBe(CHECK_VIOLATION);
    expect(await bad({ key: 'agent:not-an-id' })).toBe(CHECK_VIOLATION);
    expect(await bad({ key: `api_key:${newId('key')}`, tokens: -1 })).toBe(CHECK_VIOLATION);
    expect(await bad({ key: `api_key:${newId('key')}`, tokens: 100_001 })).toBe(CHECK_VIOLATION);
    expect(await bad({ key: `mcp_hour:${newId('ctr')}` })).toBe(CHECK_VIOLATION);
    expect(await bad({ key: 'workspace' })).toBe(UNIQUE_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx.insert(rateBuckets).values(bucket(a, ws, { key: `webhook:${newId('whk')}`, tokens: 0.5 })),
    );
    // D-139: channels (web chat by webhook ID, the Playground by user ID) have their own prefix.
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(rateBuckets)
        .values([
          bucket(a, ws, { key: `channel:${newId('whk')}` }),
          bucket(a, ws, { key: `channel:${newId('usr')}` }),
        ]),
    );
    // D-227: a connector tool's call limits, per minute and per day (up to 100,000 a day).
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(rateBuckets)
        .values([
          bucket(a, ws, { key: `mcp_minute:${newId('ctr')}`, tokens: 599 }),
          bucket(a, ws, { key: `mcp_day:${newId('ctr')}`, tokens: 99_999 }),
        ]),
    );
  });

  it('keeps the per-source limit of a policy between 1 and 6000, 300 by default', async () => {
    const ws = a.workspaceIds[0];
    const [row] = await withTenant(a.ctx, (tx) =>
      tx
        .select({ limit: policies.sourceRateLimit })
        .from(policies)
        .where(eq(policies.workspaceId, ws)),
    );
    expect(row).toEqual({ limit: 300 });
    for (const sourceRateLimit of [0, 6001]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(policies).set({ sourceRateLimit }).where(eq(policies.workspaceId, ws)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('goes with its workspace', async () => {
    const ws = a.workspaceIds[1];
    await pg.psql(`delete from policies where workspace_id = '${ws}'`, 'postgres');
    await pg.psql(`delete from workspaces where id = '${ws}'`, 'postgres');
    expect(await pg.psql(`select count(*) from rate_buckets where workspace_id = '${ws}'`)).toBe(
      '0',
    );
  });
});
