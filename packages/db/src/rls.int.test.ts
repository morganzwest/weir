// Tenant isolation for organisations and workspaces (SEC-01, SEC-02, FR-02, BUILD_PLAN T0.3).
// Runs against the real infra/postgres image with the real roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, closeDatabase, configureDatabase, ownerDatabase } from './client';
import { InvalidIdError, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Isolation test' };

/** Walks the cause chain (Drizzle wraps driver errors) to the Postgres SQLSTATE. */
function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return code;
    }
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

const INSUFFICIENT_PRIVILEGE = '42501'; // includes "new row violates row-level security policy"
const CHECK_VIOLATION = '23514';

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

/** Creates the organisation and its workspaces through withTenant, as the application will. */
async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(organisations).values({ id: tenant.orgId, name, slug: name.toLowerCase() });
    await tx.insert(workspaces).values([
      { id: tenant.workspaceIds[0], orgId: tenant.orgId, name: 'Production' },
      { id: tenant.workspaceIds[1], orgId: tenant.orgId, name: 'Staging' },
    ]);
  });
}

describe('row level security on organisations and workspaces', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    // One connection, so the "settings do not leak" test reuses the connection withTenant used.
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl, poolMax: 1 });
    await seed(a, 'Acme');
    await seed(b, 'Bravo');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('reads as weir_app', () => {
    it('sees only its own organisation', async () => {
      const rows = await withTenant(a.ctx, (tx) => tx.select().from(organisations));
      expect(rows.map((r) => r.id)).toEqual([a.orgId]);
      const rowsB = await withTenant(b.ctx, (tx) => tx.select().from(organisations));
      expect(rowsB.map((r) => r.id)).toEqual([b.orgId]);
    });

    it('cannot read another organisation even by ID or slug', async () => {
      const byId = await withTenant(a.ctx, (tx) =>
        tx.select().from(organisations).where(eq(organisations.id, b.orgId)),
      );
      const bySlug = await withTenant(a.ctx, (tx) =>
        tx.select().from(organisations).where(eq(organisations.slug, 'bravo')),
      );
      expect(byId).toEqual([]);
      expect(bySlug).toEqual([]);
    });

    it('sees only the workspaces of its own organisation', async () => {
      const rows = await withTenant(a.ctx, (tx) =>
        tx.select().from(workspaces).orderBy(workspaces.id),
      );
      expect(rows.map((r) => r.id)).toEqual([...a.workspaceIds].sort());
      expect(rows.every((r) => r.orgId === a.orgId)).toBe(true);
    });

    it('cannot read another organisation’s workspace by ID or org_id', async () => {
      const rows = await withTenant(a.ctx, (tx) =>
        tx
          .select()
          .from(workspaces)
          .where(sql`${workspaces.id} = ${b.workspaceIds[0]} or ${workspaces.orgId} = ${b.orgId}`),
      );
      expect(rows).toEqual([]);
    });

    it('lists every workspace of the organisation whatever app.workspace_ids holds', async () => {
      const rows = await withTenant({ ...a.ctx, workspaceIds: [] }, (tx) =>
        tx.select({ id: workspaces.id }).from(workspaces),
      );
      expect(rows).toHaveLength(2);
    });

    it('sees nothing for an organisation that does not exist', async () => {
      const ghost = makeTenant();
      const [orgs, wss] = await withTenant(ghost.ctx, (tx) =>
        Promise.all([tx.select().from(organisations), tx.select().from(workspaces)]),
      );
      expect(orgs).toEqual([]);
      expect(wss).toEqual([]);
    });

    it('sees nothing without a tenant context', async () => {
      const db = await appDatabase();
      expect(await db.select().from(organisations)).toEqual([]);
      expect(await db.select().from(workspaces)).toEqual([]);
    });

    it('does not leak tenant settings to the next use of a pooled connection', async () => {
      const inside = await withTenant(a.ctx, (tx) =>
        tx.execute<{ org: string; ws: string; usr: string }>(
          sql`select current_setting('app.org_id', true) as org, current_setting('app.workspace_ids', true) as ws, current_setting('app.user_id', true) as usr`,
        ),
      );
      expect(inside.rows[0]).toEqual({
        org: a.orgId,
        ws: a.workspaceIds.join(','),
        usr: '',
      });
      const db = await appDatabase();
      const after = await db.execute<{ org: string | null }>(
        sql`select current_setting('app.org_id', true) as org`,
      );
      expect(after.rows[0]?.org ?? '').toBe('');
      expect(await db.select().from(organisations)).toEqual([]);
    });
  });

  describe('writes as weir_app', () => {
    it('cannot create an organisation other than the one in context', async () => {
      const other = newId('org');
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(organisations).values({ id: other, name: 'Rogue', slug: 'rogue' }),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('cannot create a workspace in another organisation', async () => {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(workspaces).values({ id: newId('ws'), orgId: b.orgId, name: 'Rogue' }),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('cannot move its own workspace or organisation into another tenant', async () => {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .update(workspaces)
              .set({ orgId: b.orgId })
              .where(eq(workspaces.id, a.workspaceIds[0])),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .update(organisations)
              .set({ id: newId('org') })
              .where(eq(organisations.id, a.orgId)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    });

    it('cannot update or delete another organisation’s rows (they are invisible)', async () => {
      const [updatedOrgs, updatedWs, deletedWs, deletedOrgs] = await withTenant(
        a.ctx,
        async (tx) => [
          await tx
            .update(organisations)
            .set({ name: 'Hijacked' })
            .where(eq(organisations.id, b.orgId))
            .returning(),
          await tx
            .update(workspaces)
            .set({ name: 'Hijacked' })
            .where(eq(workspaces.orgId, b.orgId))
            .returning(),
          await tx.delete(workspaces).where(eq(workspaces.orgId, b.orgId)).returning(),
          await tx.delete(organisations).where(eq(organisations.id, b.orgId)).returning(),
        ],
      );
      expect([updatedOrgs, updatedWs, deletedWs, deletedOrgs]).toEqual([[], [], [], []]);

      const bRows = await withTenant(b.ctx, async (tx) => ({
        org: await tx.select().from(organisations),
        ws: await tx.select().from(workspaces).orderBy(workspaces.id),
      }));
      expect(bRows.org.map((r) => r.name)).toEqual(['Bravo']);
      expect(bRows.ws.map((r) => r.name).sort()).toEqual(['Production', 'Staging']);
    });

    it('can write its own rows, and the database maintains updated_at', async () => {
      const before = await withTenant(a.ctx, (tx) =>
        tx.select().from(workspaces).where(eq(workspaces.id, a.workspaceIds[1])),
      );
      const [after] = await withTenant(a.ctx, (tx) =>
        tx
          .update(workspaces)
          .set({ description: 'Pre-release checks' })
          .where(eq(workspaces.id, a.workspaceIds[1]))
          .returning(),
      );
      expect(after?.description).toBe('Pre-release checks');
      // D-58: timestamps come back as ISO 8601 UTC strings.
      expect(after?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(Date.parse(after?.updatedAt ?? '')).toBeGreaterThan(
        Date.parse(before[0]?.updatedAt ?? ''),
      );
    });

    it('rolls back everything when the callback throws', async () => {
      const id = newId('ws');
      await expect(
        withTenant(a.ctx, async (tx) => {
          await tx.insert(workspaces).values({ id, orgId: a.orgId, name: 'Doomed' });
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      const rows = await withTenant(a.ctx, (tx) =>
        tx.select().from(workspaces).where(eq(workspaces.id, id)),
      );
      expect(rows).toEqual([]);
    });

    it('cannot write without a tenant context', async () => {
      const db = await appDatabase();
      const id = newId('org');
      expect(
        await failure(db.insert(organisations).values({ id, name: 'Nobody', slug: 'nobody' })),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    });
  });

  describe('schema guarantees', () => {
    it('rejects IDs with the wrong TypeID prefix', async () => {
      const wrong = newId('ws') as unknown as OrgId;
      // withTenant refuses the context before the database sees it.
      await expect(
        withTenant({ ...a.ctx, orgId: wrong }, (tx) =>
          tx.insert(organisations).values({ id: wrong, name: 'Bad', slug: 'bad' }),
        ),
      ).rejects.toThrow(InvalidIdError);
      // Column values are not checked by withTenant; the check constraints hold in the database.
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(workspaces).values({
              id: newId('org') as unknown as WorkspaceId,
              orgId: a.orgId,
              name: 'Bad',
            }),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(workspaces).values({
              id: 'ws_NOTATYPEID000000000000000' as WorkspaceId,
              orgId: a.orgId,
              name: 'Bad',
            }),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    });

    it('weir_app cannot turn row level security off or read migration history', async () => {
      const db = await appDatabase();
      expect(
        await failure(db.execute(sql`alter table organisations disable row level security`)),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      expect(
        await failure(db.execute(sql`alter table workspaces no force row level security`)),
      ).toBe(INSUFFICIENT_PRIVILEGE);
      expect(await failure(db.execute(sql`select * from drizzle.__drizzle_migrations`))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
    });

    it('applies the policies to the table owner too (FORCE ROW LEVEL SECURITY)', async () => {
      const owner = ownerDatabase();
      expect(await owner.select().from(organisations)).toEqual([]);
      expect(await owner.select().from(workspaces)).toEqual([]);
      const flags = await owner.execute<{ relname: string; rls: boolean; forced: boolean }>(
        sql`select relname, relrowsecurity as rls, relforcerowsecurity as forced from pg_class
            where relname in ('organisations', 'workspaces') order by relname`,
      );
      expect(flags.rows).toEqual([
        { relname: 'organisations', rls: true, forced: true },
        { relname: 'workspaces', rls: true, forced: true },
      ]);
    });
  });

  describe('runtime role guard', () => {
    it('refuses to run withTenant on a role that bypasses RLS', async () => {
      await configureDatabase({ appUrl: pg.superuserUrl, ownerUrl: pg.ownerUrl });
      try {
        await expect(withTenant(a.ctx, (tx) => tx.select().from(organisations))).rejects.toThrow(
          /subject to row level security/,
        );
      } finally {
        await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl, poolMax: 1 });
      }
    });
  });
});
