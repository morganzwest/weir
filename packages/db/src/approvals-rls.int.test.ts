// approvals and the approval tenant lookup (SPEC FR-80..84, §10, SEC-01, D-28, D-132): tenant
// isolation, grants, check constraints, the decided-row guard and approval_tenant(). Runs against
// the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approvalTenant } from './approval-tenant';
import { closeDatabase, configureDatabase } from './client';
import {
  type ApprovalId,
  type EventId,
  type FlowId,
  newId,
  type OrgId,
  type RunId,
  type StepId,
  type WorkspaceId,
} from './ids';
import { runMigrations } from './migrate';
import {
  approvals,
  events,
  flows,
  flowVersions,
  organisations,
  runs,
  steps,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Approval tables test' };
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
  runId: RunId;
  stepId: StepId;
  correlationId: ReturnType<typeof newId<'cor'>>;
}

/** Two workspaces per tenant, each with a flow, a run parked at an approval step. */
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
        name: 'Refund',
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
      const eventId: EventId = newId('evt');
      const correlationId = newId('cor');
      await tx.insert(events).values({
        id: eventId,
        orgId: tenant.orgId,
        workspaceId,
        ts: '2026-12-05T10:00:00.000Z',
        name: 'guest.refund.requested',
        data: {},
        source: { kind: 'api', label: 'Test' },
        correlationId,
        causationId: null,
        hop: 0,
        status: 'accepted',
        reason: null,
        checks: [],
      });
      const runId = newId('run');
      await tx.insert(runs).values({
        id: runId,
        orgId: tenant.orgId,
        workspaceId,
        flowId,
        flowVersion: 1,
        snapshot: { schemaVersion: 1 },
        eventId,
        correlationId,
        hop: 0,
        status: 'waiting',
        cursor: 'ok',
      });
      const stepId = newId('stp');
      await tx.insert(steps).values({
        id: stepId,
        orgId: tenant.orgId,
        workspaceId,
        runId,
        nodeId: 'ok',
        name: 'Finance approval',
        type: 'approval',
        status: 'waiting',
        startedAt: '2026-12-05T10:00:01.000Z',
      });
      fixtures.push({ workspaceId, flowId, runId, stepId, correlationId });
    }
  });
  return fixtures as [Fixture, Fixture];
}

function approvalRow(
  tenant: Tenant,
  fixture: Fixture,
  patch: Partial<typeof approvals.$inferInsert> = {},
): typeof approvals.$inferInsert & { id: ApprovalId } {
  return {
    id: newId('apr'),
    orgId: tenant.orgId,
    workspaceId: fixture.workspaceId,
    runId: fixture.runId,
    stepId: fixture.stepId,
    flowId: fixture.flowId,
    nodeId: 'ok',
    stepName: 'Finance approval',
    title: 'Refund needs Finance approval',
    role: 'approver',
    sla: 'PT4H',
    slaDueAt: '2026-12-05T14:00:01.000Z',
    risk: 'high',
    context: { reservationId: 'AA-26001' },
    correlationId: fixture.correlationId,
    ...patch,
  };
}

describe('approval tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aFix: [Fixture, Fixture];
  let bFix: [Fixture, Fixture];
  let aApr: ApprovalId;
  let a2Apr: ApprovalId;
  let bApr: ApprovalId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    aFix = await seed(a, 'acme');
    bFix = await seed(b, 'bravo');
    const insert = async (tenant: Tenant, fixture: Fixture) => {
      const row = approvalRow(tenant, fixture);
      await withTenant(tenant.ctx, (tx) => tx.insert(approvals).values(row));
      return row.id;
    };
    aApr = await insert(a, aFix[0]);
    a2Apr = await insert(a, aFix[1]);
    bApr = await insert(b, bFix[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the approvals of its own workspaces', async () => {
    const ids = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: approvals.id }).from(approvals))).map(
        (r) => r.id,
      );
    expect(await ids(b.ctx)).toEqual([bApr]);
    expect(await ids(a1Only())).toEqual([aApr]);
    expect((await ids(a.ctx)).sort()).toEqual([aApr, a2Apr].sort());
  });

  it('refuses approvals in another tenant or for a run of another workspace', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(approvals).values(approvalRow(a, aFix[0], { nodeId: 'other' })),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(approvals)
            .values(
              approvalRow(
                a,
                { ...aFix[0], workspaceId: a.workspaceIds[1] },
                { status: 'withdrawn', decidedAt: '2026-12-05T10:05:00.000Z' },
              ),
            ),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    // Tenant b cannot decide tenant a's approval: the update matches nothing.
    const decided = await withTenant(b.ctx, (tx) =>
      tx
        .update(approvals)
        .set({ status: 'approved', decidedAt: '2026-12-05T10:05:00.000Z' })
        .where(eq(approvals.id, aApr))
        .returning(),
    );
    expect(decided).toEqual([]);
  });

  it('keeps one pending approval per step and checks statuses, roles and decisions', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(approvals).values(approvalRow(a, aFix[0]))),
      ),
    ).toBe(UNIQUE_VIOLATION);
    const bad: Partial<typeof approvals.$inferInsert>[] = [
      { status: 'expired' as never },
      { role: 'builder' as never },
      { risk: 'extreme' as never },
      { context: [] as never },
      { title: '' },
      { requestedByAgent: 'agent-1' as never },
      // Pending rows carry no decision; decided rows say when.
      { decidedAt: '2026-12-05T10:05:00.000Z' },
      { status: 'approved', decidedAt: null },
      // Rejecting needs a comment (FR-82).
      { status: 'rejected', decidedAt: '2026-12-05T10:05:00.000Z', comment: '  ' },
    ];
    for (const patch of bad) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.insert(approvals).values(approvalRow(a, aFix[0], patch))),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('never deletes approvals, never rewrites what was asked and freezes a decision', async () => {
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.delete(approvals).where(eq(approvals.id, aApr)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const patch of [
      { title: 'Something else' },
      { role: 'owner' as const },
      { runId: aFix[1].runId },
      { context: {} },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.update(approvals).set(patch).where(eq(approvals.id, aApr))),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    await withTenant(a.ctx, (tx) =>
      tx
        .update(approvals)
        .set({ slaBreachedAt: '2026-12-05T14:00:02.000Z' })
        .where(eq(approvals.id, aApr)),
    );
    // The breach mark is set once.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(approvals)
            .set({ slaBreachedAt: '2026-12-05T15:00:00.000Z' })
            .where(eq(approvals.id, aApr)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // D-279: a pending approval can be delegated (all three or none, with a time).
    const delegate = newId('usr');
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(approvals).set({ delegatedTo: delegate }).where(eq(approvals.id, aApr)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx
        .update(approvals)
        .set({ delegatedTo: delegate, delegatedAt: '2026-12-05T14:05:00.000Z' })
        .where(eq(approvals.id, aApr)),
    );
    const [done] = await withTenant(a.ctx, (tx) =>
      tx
        .update(approvals)
        .set({ status: 'approved', decidedAt: '2026-12-05T14:10:00.000Z', comment: 'Fine.' })
        .where(eq(approvals.id, aApr))
        .returning({ status: approvals.status }),
    );
    expect(done).toEqual({ status: 'approved' });
    // The first decision wins, even for a writer that skips the service.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(approvals)
            .set({ status: 'rejected', comment: 'No.' })
            .where(eq(approvals.id, aApr)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // A decided approval's delegation is frozen too.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(approvals)
            .set({ delegatedTo: null, delegatedAt: null })
            .where(eq(approvals.id, aApr)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('tells an engine worker the tenant of an approval, and nothing else', async () => {
    expect(await approvalTenant(a2Apr)).toEqual({
      orgId: a.orgId,
      workspaceId: a.workspaceIds[1],
    });
    expect(await approvalTenant(bApr)).toEqual({
      orgId: b.orgId,
      workspaceId: bFix[0].workspaceId,
    });
    expect(await approvalTenant(newId('apr'))).toBeNull();
    expect(await approvalTenant("apr_' or true --")).toBeNull();
    const leaked = await withTenant(b.ctx, async (tx) => {
      await tx.execute(sql`select set_config('app.approval_lookup', ${a2Apr}, true)`);
      return tx.select({ id: approvals.id }).from(approvals).where(eq(approvals.id, a2Apr));
    });
    expect(leaked).toEqual([]);
    const direct = await pg.psql(`select count(*) from approval_tenant('${a2Apr}')`, 'weir_app');
    expect(direct).toBe('1');
  });
});
