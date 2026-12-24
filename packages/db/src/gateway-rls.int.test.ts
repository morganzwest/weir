// events and policies tables (SPEC §10, FR-22..24, FR-100, SEC-01, D-05, D-77): tenant isolation,
// the application role's grants, check constraints and the migration's policy backfill. Runs
// against the real infra/postgres image, roles and migrations.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase, openDatabase } from './client';
import { type EventId, newId, type OrgId, typeIdPattern, type WorkspaceId } from './ids';
import { applyMigrations, migrationsFolder, runMigrations } from './migrate';
import { events, organisations, policies, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Gateway tables test' };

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
    for (const [i, id] of tenant.workspaceIds.entries()) {
      await tx.insert(workspaces).values({ id, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
      await tx.insert(policies).values({ id: newId('pol'), orgId: tenant.orgId, workspaceId: id });
    }
  });
}

function eventRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof events.$inferInsert> = {},
) {
  return {
    id: newId('evt') as EventId,
    orgId: tenant.orgId,
    workspaceId,
    ts: '2026-12-05T10:00:00.000Z',
    name: 'guest.checkin.requested',
    data: { reservationId: 'AA-1' },
    source: { kind: 'human', id: newId('usr'), label: 'Sam' },
    correlationId: newId('cor'),
    hop: 0,
    status: 'accepted' as const,
    checks: [],
    ...patch,
  };
}

describe('events and policies tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  /** Workspace A1 only, as a request scoped to one workspace would see it. */
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    await withTenant(a.ctx, (tx) => tx.insert(events).values(eventRow(a, a.workspaceIds[0])));
    await withTenant(a.ctx, (tx) => tx.insert(events).values(eventRow(a, a.workspaceIds[1])));
    await withTenant(b.ctx, (tx) => tx.insert(events).values(eventRow(b, b.workspaceIds[0])));
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only its own events and policies', async () => {
    const seen = await withTenant(b.ctx, async (tx) => ({
      events: await tx.select({ ws: events.workspaceId }).from(events),
      policies: await tx.select({ ws: policies.workspaceId }).from(policies),
    }));
    expect(seen.events.map((r) => r.ws)).toEqual([b.workspaceIds[0]]);
    expect(seen.policies.map((r) => r.ws).sort()).toEqual([...b.workspaceIds].sort());
  });

  it('hides workspaces of the same organisation that are not in the context', async () => {
    const seen = await withTenant(a1Only(), async (tx) => ({
      events: await tx.select({ ws: events.workspaceId }).from(events),
      policies: await tx.select({ ws: policies.workspaceId }).from(policies),
    }));
    expect(seen.events.map((r) => r.ws)).toEqual([a.workspaceIds[0]]);
    expect(seen.policies.map((r) => r.ws)).toEqual([a.workspaceIds[0]]);
  });

  it('refuses writes into another tenant or workspace', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(events).values(eventRow(a, a.workspaceIds[0]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) => tx.insert(events).values(eventRow(a, a.workspaceIds[1]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const updated = await withTenant(b.ctx, (tx) =>
      tx
        .update(policies)
        .set({ maxHops: 3 })
        .where(sql`${policies.workspaceId} = ${a.workspaceIds[0]}`)
        .returning(),
    );
    expect(updated).toEqual([]);
  });

  it('never lets the application update or delete an event (immutable, golden rule 2)', async () => {
    expect(await failure(withTenant(a.ctx, (tx) => tx.update(events).set({ name: 'x.y' })))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(events)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(policies)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it('enforces the envelope rules in the database', async () => {
    const ws = a.workspaceIds[0];
    const bad: Partial<typeof events.$inferInsert>[] = [
      { name: 'Not.Valid' },
      { name: 'single' },
      { hop: -1 },
      { status: 'blocked' }, // blocked without a reason (FR-24)
      { reason: 'accepted events have no reason' },
      { ts: '2026-12-05T10:00:00.000123Z' },
      { data: [] as unknown as Record<string, unknown> },
      { source: { kind: 'robot', label: 'x' } },
      { contractVersion: 1 },
      { idempotencyKey: '' },
    ];
    for (const patch of bad) {
      expect(
        await failure(withTenant(a.ctx, (tx) => tx.insert(events).values(eventRow(a, ws, patch)))),
        JSON.stringify(patch),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('keeps one policy per workspace within its ranges', async () => {
    const ws = a.workspaceIds[0];
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(policies).values({ id: newId('pol'), orgId: a.orgId, workspaceId: ws }),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    for (const patch of [
      { maxHops: 1 },
      { maxAgents: 21 },
      { rateLimit: 0 },
      { idemWindowMin: 1441 },
      { approvalTier: 'none' },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(policies).set(patch).where(sql`${policies.workspaceId} = ${ws}`),
          ),
        ),
        JSON.stringify(patch),
      ).toBe(CHECK_VIOLATION);
    }
  });
});

describe('migration 0003 policy backfill (D-05)', () => {
  let pg: TestPostgres;
  let earlier = '';

  beforeAll(async () => {
    pg = await startPostgres();
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    // A copy of the migrations folder that stops before 0003.
    earlier = mkdtempSync(join(tmpdir(), 'weir-migrations-'));
    cpSync(migrationsFolder, earlier, { recursive: true });
    const journalPath = join(earlier, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: { tag: string }[];
    };
    const index = journal.entries.findIndex((e) => e.tag.startsWith('0003_'));
    expect(index).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, index);
    writeFileSync(journalPath, JSON.stringify(journal));
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
    rmSync(earlier, { recursive: true, force: true });
  });

  it('gives every existing workspace a default policy and keeps workspaces under forced RLS', async () => {
    const owner = openDatabase('owner', pg.ownerUrl, 1);
    try {
      await applyMigrations(owner.db, earlier);
    } finally {
      await owner.close();
    }
    const tenant = makeTenant();
    await withTenant(tenant.ctx, async (tx) => {
      await tx.execute(
        sql`insert into organisations (id, name, slug) values (${tenant.orgId}, 'Old', ${`old-${tenant.orgId}`})`,
      );
      for (const id of tenant.workspaceIds) {
        await tx.execute(
          sql`insert into workspaces (id, org_id, name) values (${id}, ${tenant.orgId}, 'Old')`,
        );
      }
    });

    await runMigrations(pg.ownerUrl);

    const rows = await withTenant(tenant.ctx, (tx) => tx.select().from(policies));
    expect(rows.map((r) => r.workspaceId).sort()).toEqual([...tenant.workspaceIds].sort());
    const pattern = new RegExp(typeIdPattern('pol'));
    for (const row of rows) {
      expect(row.id).toMatch(pattern);
      expect(row).toMatchObject({
        orgId: tenant.orgId,
        maxHops: 8,
        rateLimit: 600,
        loopDetect: true,
      });
    }
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    const forced = await pg.psql(
      "select relforcerowsecurity from pg_class where relname = 'workspaces'",
    );
    expect(forced).toBe('t');
  });
});
