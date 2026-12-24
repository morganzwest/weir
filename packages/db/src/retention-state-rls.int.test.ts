// retention_state and retention_scrub() (T6.3, SPEC FR-96, SEC-01): tenant isolation, grants and
// the definer function's tenant guard. Runs against the real infra/postgres image, roles and
// migrations. The sweep itself is tested in @weir/core (privacy/retention.int.test.ts).

import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { retentionWorkspaces } from './retention-workspaces';
import { organisations, retentionState, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Retention state test' };
const INSUFFICIENT_PRIVILEGE = '42501';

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
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceId = newId('ws');
  return { orgId, workspaceId, ctx: { orgId, workspaceIds: [workspaceId], actor } };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    await tx.insert(workspaces).values({ id: tenant.workspaceId, orgId: tenant.orgId, name });
    await tx
      .insert(retentionState)
      .values({ workspaceId: tenant.workspaceId, orgId: tenant.orgId });
  });
}

describe('retention_state table (FR-96)', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only its own row and refuses writes for another tenant', async () => {
    const rows = await withTenant(a.ctx, (tx) =>
      tx.select({ ws: retentionState.workspaceId }).from(retentionState),
    );
    expect(rows).toEqual([{ ws: a.workspaceId }]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(retentionState)
            .values({ workspaceId: newId('ws'), orgId: b.orgId, ledgerSeq: 1 }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(retentionState)
        .set({ ledgerSeq: 9 })
        .where(sql`${retentionState.workspaceId} = ${b.workspaceId}`)
        .returning({ ws: retentionState.workspaceId }),
    );
    expect(updated).toEqual([]);
  });

  it('lets the application move the watermarks but not delete rows', async () => {
    const updated = await withTenant(a.ctx, (tx) =>
      tx.update(retentionState).set({ ledgerSeq: 3 }).returning({ seq: retentionState.ledgerSeq }),
    );
    expect(updated).toEqual([{ seq: 3 }]);
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(retentionState)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it('refuses retention_scrub() for a workspace outside the tenant context', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.execute(sql`SELECT retention_scrub(${b.workspaceId}, 'payload', '-infinity', now())`),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('lists every workspace for the nightly job', async () => {
    const all = await retentionWorkspaces();
    expect(all).toEqual(
      expect.arrayContaining([
        { orgId: a.orgId, workspaceId: a.workspaceId },
        { orgId: b.orgId, workspaceId: b.workspaceId },
      ]),
    );
  });
});
