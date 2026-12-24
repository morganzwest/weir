// runs and route_skips (SPEC §10, FR-70, FR-74, SEC-01, D-15, D-16, D-103): tenant isolation,
// grants and check constraints. Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type EventId, type FlowId, newId, type OrgId, type RunId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { events, flows, flowVersions, organisations, routeSkips, runs, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Run tables test' };
const HASH = 'b'.repeat(64);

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

interface Fixture {
  workspaceId: WorkspaceId;
  flowId: FlowId;
  eventId: EventId;
}

async function seed(tenant: Tenant, name: string): Promise<[Fixture, Fixture]> {
  const fixtures: Fixture[] = [];
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, workspaceId] of tenant.workspaceIds.entries()) {
      await tx
        .insert(workspaces)
        .values({ id: workspaceId, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
      const flowId = newId('flw');
      await tx.insert(flows).values({
        id: flowId,
        orgId: tenant.orgId,
        workspaceId,
        name: 'Late checkout',
        draft: { schemaVersion: 1 },
        draftHash: HASH,
      });
      await tx.insert(flowVersions).values({
        flowId,
        version: 1,
        orgId: tenant.orgId,
        workspaceId,
        definition: { schemaVersion: 1 },
        definitionHash: HASH,
        note: 'First version',
      });
      await tx
        .update(flows)
        .set({ status: 'active', currentVersion: 1 })
        .where(eq(flows.id, flowId));
      const eventId = newId('evt');
      await tx.insert(events).values({
        id: eventId,
        orgId: tenant.orgId,
        workspaceId,
        ts: '2026-12-05T10:00:00.000Z',
        name: 'guest.checkout.late_request',
        data: {},
        source: { kind: 'api', label: 'Test' },
        correlationId: newId('cor'),
        causationId: null,
        hop: 0,
        status: 'accepted',
        reason: null,
        checks: [],
      });
      fixtures.push({ workspaceId, flowId, eventId });
    }
  });
  return fixtures as [Fixture, Fixture];
}

function runRow(
  tenant: Tenant,
  fixture: Fixture,
  patch: Partial<typeof runs.$inferInsert> = {},
): typeof runs.$inferInsert & { id: RunId } {
  return {
    id: newId('run'),
    orgId: tenant.orgId,
    workspaceId: fixture.workspaceId,
    flowId: fixture.flowId,
    flowVersion: 1,
    snapshot: { schemaVersion: 1 },
    eventId: fixture.eventId,
    correlationId: newId('cor'),
    hop: 0,
    cursor: 'n1',
    ...patch,
  };
}

describe('run tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aFix: [Fixture, Fixture];
  let bFix: [Fixture, Fixture];
  let aRun: RunId;
  let a2Run: RunId;
  let bRun: RunId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    aFix = await seed(a, 'acme');
    bFix = await seed(b, 'bravo');
    const insert = async (tenant: Tenant, fixture: Fixture) => {
      const row = runRow(tenant, fixture);
      await withTenant(tenant.ctx, (tx) => tx.insert(runs).values(row));
      await withTenant(tenant.ctx, (tx) =>
        tx.insert(routeSkips).values({
          eventId: fixture.eventId,
          flowId: fixture.flowId,
          orgId: tenant.orgId,
          workspaceId: fixture.workspaceId,
          flowVersion: 1,
          reason: 'duplicate',
          duplicateOf: row.id,
        }),
      );
      return row.id;
    };
    aRun = await insert(a, aFix[0]);
    a2Run = await insert(a, aFix[1]);
    bRun = await insert(b, bFix[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the runs and skips of its own workspaces', async () => {
    const ids = async (ctx: TenantCtx) => ({
      runs: (await withTenant(ctx, (tx) => tx.select({ id: runs.id }).from(runs))).map((r) => r.id),
      skips: (
        await withTenant(ctx, (tx) => tx.select({ id: routeSkips.duplicateOf }).from(routeSkips))
      ).map((r) => r.id),
    });
    expect(await ids(b.ctx)).toEqual({ runs: [bRun], skips: [bRun] });
    expect(await ids(a1Only())).toEqual({ runs: [aRun], skips: [aRun] });
    const seenA = await ids(a.ctx);
    expect(seenA.runs.sort()).toEqual([aRun, a2Run].sort());
    expect(seenA.skips.sort()).toEqual([aRun, a2Run].sort());
  });

  it('refuses writes into another tenant or workspace', async () => {
    expect(
      await failure(withTenant(b.ctx, (tx) => tx.insert(runs).values(runRow(a, aFix[0])))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(withTenant(a1Only(), (tx) => tx.insert(runs).values(runRow(a, aFix[1])))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const moved = await withTenant(b.ctx, (tx) =>
      tx.update(runs).set({ status: 'cancelled' }).where(eq(runs.id, aRun)).returning(),
    );
    expect(moved).toEqual([]);
  });

  it('keeps a run in the workspace of its flow and pinned to a real version', async () => {
    // Workspace 2 of the same tenant is visible, but the flow belongs to workspace 1.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(runs).values(runRow(a, { ...aFix[0], workspaceId: a.workspaceIds[1] })),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(runs).values(runRow(a, aFix[0], { flowVersion: 9 }))),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('allows an unpinned run only for test traffic (D-16)', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(runs).values(runRow(a, aFix[0], { flowVersion: null, draftRevision: 3 })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(runs)
        .values(runRow(a, aFix[0], { flowVersion: null, draftRevision: 3, test: true })),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(runs).values(runRow(a, aFix[0], { status: 'skipped' as never })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(runs).values(runRow(a, aFix[0], { idempotencyKey: 'reservation-1' })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('never deletes runs and never changes what a run executes', async () => {
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(runs).where(eq(runs.id, aRun))))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.update(runs).set({ snapshot: {} }).where(eq(runs.id, aRun))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.update(runs).set({ flowVersion: 1 }).where(eq(runs.id, aRun))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const [moved] = await withTenant(a.ctx, (tx) =>
      tx
        .update(runs)
        .set({ status: 'running', startedAt: '2026-12-05T10:00:01.000Z' })
        .where(eq(runs.id, aRun))
        .returning({ status: runs.status, updatedAt: runs.updatedAt, createdAt: runs.createdAt }),
    );
    expect(moved?.status).toBe('running');
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(routeSkips).where(eq(routeSkips.duplicateOf, aRun))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });
});
