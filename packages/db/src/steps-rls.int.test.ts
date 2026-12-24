// steps and the run tenant lookup (SPEC §6.4, §10, FR-71, SEC-01, D-99, D-104): tenant isolation,
// grants, check constraints and run_tenant(). Runs against the real infra/postgres image, roles
// and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import {
  type EventId,
  type FlowId,
  newId,
  type OrgId,
  type RunId,
  type StepId,
  type WorkspaceId,
} from './ids';
import { runMigrations } from './migrate';
import { runTenant } from './run-tenant';
import { events, flows, flowVersions, organisations, runs, steps, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Step tables test' };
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

function stepRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  runId: RunId,
  patch: Partial<typeof steps.$inferInsert> = {},
): typeof steps.$inferInsert & { id: StepId } {
  return {
    id: newId('stp'),
    orgId: tenant.orgId,
    workspaceId,
    runId,
    nodeId: 'n2',
    name: 'Look up reservation',
    type: 'record',
    status: 'running',
    startedAt: '2026-12-05T10:00:01.000Z',
    ...patch,
  };
}

describe('step tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aFix: [Fixture, Fixture];
  let bFix: [Fixture, Fixture];
  let aRun: RunId;
  let a2Run: RunId;
  let bRun: RunId;
  let aStep: StepId;
  let a2Step: StepId;
  let bStep: StepId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    aFix = await seed(a, 'acme');
    bFix = await seed(b, 'bravo');
    const insert = async (tenant: Tenant, fixture: Fixture) => {
      const row = runRow(tenant, fixture);
      const step = stepRow(tenant, fixture.workspaceId, row.id);
      await withTenant(tenant.ctx, async (tx) => {
        await tx.insert(runs).values(row);
        await tx.insert(steps).values(step);
      });
      return [row.id, step.id] as const;
    };
    [aRun, aStep] = await insert(a, aFix[0]);
    [a2Run, a2Step] = await insert(a, aFix[1]);
    [bRun, bStep] = await insert(b, bFix[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the steps of its own workspaces', async () => {
    const ids = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: steps.id }).from(steps))).map((r) => r.id);
    expect(await ids(b.ctx)).toEqual([bStep]);
    expect(await ids(a1Only())).toEqual([aStep]);
    expect((await ids(a.ctx)).sort()).toEqual([aStep, a2Step].sort());
  });

  it('refuses steps in another tenant, workspace or run', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(steps).values(stepRow(a, aFix[0].workspaceId, aRun, { nodeId: 'n3' })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // Visible workspace 2 of the same tenant, but the run is in workspace 1.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(steps).values(stepRow(a, a.workspaceIds[1], aRun, { nodeId: 'n3' })),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    const moved = await withTenant(b.ctx, (tx) =>
      tx.update(steps).set({ status: 'failed' }).where(eq(steps.id, aStep)).returning(),
    );
    expect(moved).toEqual([]);
  });

  it('keeps one step per node of a run and checks statuses, ports and attempts', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(steps).values(stepRow(a, aFix[0].workspaceId, aRun))),
      ),
    ).toBe(UNIQUE_VIOLATION);
    const bad: Partial<typeof steps.$inferInsert>[] = [
      { status: 'paused' as never },
      { port: 'maybe' as never },
      { attempt: 0 },
      { nodeId: 'has space' },
      { logs: {} as never },
      { endedAt: '2026-12-05T09:00:00.000Z' },
    ];
    for (const [i, patch] of bad.entries()) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .insert(steps)
              .values(stepRow(a, aFix[0].workspaceId, aRun, { nodeId: `x${i}`, ...patch })),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('never deletes steps and never moves them to another run or node', async () => {
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.delete(steps).where(eq(steps.id, aStep)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const patch of [{ runId: a2Run }, { nodeId: 'n9' }, { type: 'http' as const }]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.update(steps).set(patch).where(eq(steps.id, aStep))),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    const [done] = await withTenant(a.ctx, (tx) =>
      tx
        .update(steps)
        .set({
          status: 'completed',
          output: { found: true },
          port: 'out',
          endedAt: '2026-12-05T10:00:02.000Z',
        })
        .where(eq(steps.id, aStep))
        .returning({ status: steps.status, output: steps.output }),
    );
    expect(done).toEqual({ status: 'completed', output: { found: true } });
    await withTenant(a.ctx, (tx) =>
      tx.update(runs).set({ deadlineAt: '2026-12-05T10:30:00.000Z' }).where(eq(runs.id, aRun)),
    );
  });

  it('tells an engine worker the tenant of a run, and nothing else', async () => {
    expect(await runTenant(aRun)).toEqual({ orgId: a.orgId, workspaceId: a.workspaceIds[0] });
    expect(await runTenant(bRun)).toEqual({ orgId: b.orgId, workspaceId: bFix[0].workspaceId });
    expect(await runTenant(newId('run'))).toBeNull();
    expect(await runTenant("run_' or true --")).toBeNull();
    // The lookup setting opens nothing to the application role.
    const leaked = await withTenant(b.ctx, async (tx) => {
      await tx.execute(sql`select set_config('app.run_lookup', ${aRun}, true)`);
      return tx.select({ id: runs.id }).from(runs).where(eq(runs.id, aRun));
    });
    expect(leaked).toEqual([]);
    const direct = await pg.psql(`select count(*) from run_tenant('${aRun}')`, 'weir_app');
    expect(direct).toBe('1');
  });
});
