// usage_counters and invoices (T7.9, SPEC FR-120, SEC-01, D-42, D-159): tenant isolation and
// grants. Runs against the real infra/postgres image, roles and migrations. The roll-up itself is
// tested in @weir/core (settings/usage.int.test.ts).

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { invoices, organisations, usageCounters, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Billing test' };
const INSUFFICIENT_PRIVILEGE = '42501';
const CHECK_VIOLATION = '23514';
const NOW = '2026-12-06T10:00:00.000Z';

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
      .insert(usageCounters)
      .values({ orgId: tenant.orgId, period: '2026-12', events: 5, computedAt: NOW });
    await tx.insert(invoices).values({
      orgId: tenant.orgId,
      number: 'INV-2026-011',
      periodStart: '2026-11-01T00:00:00.000Z',
      periodEnd: '2026-11-30T23:59:59.000Z',
      amountPence: 184_000,
      status: 'paid',
      issuedAt: NOW,
    });
  });
}

describe('usage_counters and invoices (FR-120)', () => {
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

  it('shows a tenant only its own rows', async () => {
    const [counters, bills] = await withTenant(a.ctx, async (tx) => [
      await tx.select({ org: usageCounters.orgId }).from(usageCounters),
      await tx.select({ org: invoices.orgId }).from(invoices),
    ]);
    expect(counters).toEqual([{ org: a.orgId }]);
    expect(bills).toEqual([{ org: a.orgId }]);
  });

  it('refuses writes for another tenant', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(usageCounters).values({ orgId: b.orgId, period: '2026-11', computedAt: NOW }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(invoices).values({
            orgId: b.orgId,
            number: 'INV-X-1',
            periodStart: NOW,
            periodEnd: NOW,
            amountPence: 1,
            issuedAt: NOW,
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(usageCounters)
        .set({ events: 99 })
        .where(eq(usageCounters.orgId, b.orgId))
        .returning({ org: usageCounters.orgId }),
    );
    expect(updated).toEqual([]);
  });

  it('lets the application update the counters but never delete them or invoices', async () => {
    const updated = await withTenant(a.ctx, (tx) =>
      tx.update(usageCounters).set({ events: 7 }).returning({ events: usageCounters.events }),
    );
    expect(updated).toEqual([{ events: 7 }]);
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(usageCounters)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(invoices)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.update(usageCounters).set({ orgId: b.orgId }))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('checks the period format and invoice status', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(usageCounters).values({ orgId: a.orgId, period: '2026-13', computedAt: NOW }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.execute(sql`update invoices set status = 'lost' where org_id = ${a.orgId}`),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('lets a tenant archive its own workspace only', async () => {
    const archived = await withTenant(a.ctx, (tx) =>
      tx
        .update(workspaces)
        .set({ archivedAt: NOW })
        .where(eq(workspaces.id, b.workspaceId))
        .returning({ id: workspaces.id }),
    );
    expect(archived).toEqual([]);
  });
});
