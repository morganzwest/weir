// flows, flow_versions and flow_triggers (SPEC §10, FR-60, FR-65, FR-66, SEC-01, D-12): tenant
// isolation, grants, check constraints, version immutability and the soft-delete guard. Runs
// against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type FlowId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { scheduleTargets } from './schedule-targets';
import { flows, flowTriggers, flowVersions, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Flow tables test' };
const HASH = 'a'.repeat(64);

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
const INTEGRITY_VIOLATION = '23000';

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
    }
  });
}

function flowRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof flows.$inferInsert> = {},
): typeof flows.$inferInsert & { id: FlowId } {
  return {
    id: newId('flw'),
    orgId: tenant.orgId,
    workspaceId,
    name: 'Early check-in request',
    draft: { schemaVersion: 1 },
    draftHash: HASH,
    ...patch,
  };
}

/** Inserts a flow with version 1 published and its trigger row, as the service does. */
async function publishedFlow(tenant: Tenant, workspaceId: WorkspaceId): Promise<FlowId> {
  const row = flowRow(tenant, workspaceId);
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(flows).values(row);
    await tx.insert(flowVersions).values({
      flowId: row.id,
      version: 1,
      orgId: tenant.orgId,
      workspaceId,
      definition: { schemaVersion: 1 },
      definitionHash: HASH,
      note: 'First version',
    });
    await tx.update(flows).set({ status: 'active', currentVersion: 1 }).where(eq(flows.id, row.id));
    await tx.insert(flowTriggers).values({
      flowId: row.id,
      orgId: tenant.orgId,
      workspaceId,
      version: 1,
      kind: 'event',
      name: 'guest.checkout.late_request',
    });
  });
  return row.id;
}

describe('flow tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aFlow: FlowId;
  let a2Flow: FlowId;
  let bFlow: FlowId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    aFlow = await publishedFlow(a, a.workspaceIds[0]);
    a2Flow = await publishedFlow(a, a.workspaceIds[1]);
    bFlow = await publishedFlow(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the flows, versions and triggers of its own workspaces', async () => {
    for (const table of [flows, flowVersions, flowTriggers] as const) {
      const idColumn = 'id' in table ? table.id : table.flowId;
      const seenB = await withTenant(b.ctx, (tx) => tx.select({ id: idColumn }).from(table));
      expect(seenB.map((r) => r.id)).toEqual([bFlow]);
      const seenA1 = await withTenant(a1Only(), (tx) => tx.select({ id: idColumn }).from(table));
      expect(seenA1.map((r) => r.id)).toEqual([aFlow]);
      const seenA = await withTenant(a.ctx, (tx) => tx.select({ id: idColumn }).from(table));
      expect(seenA.map((r) => r.id).sort()).toEqual([aFlow, a2Flow].sort());
    }
  });

  it('refuses writes into another tenant or workspace', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(flows).values(flowRow(a, a.workspaceIds[0]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) => tx.insert(flows).values(flowRow(a, a.workspaceIds[1]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(flowVersions).values({
            flowId: aFlow,
            version: 2,
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            definition: {},
            definitionHash: HASH,
            note: 'Sneaky',
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const renamed = await withTenant(b.ctx, (tx) =>
      tx
        .update(flows)
        .set({ name: 'Taken over' })
        .where(eq(flows.id, aFlow))
        .returning({ id: flows.id }),
    );
    expect(renamed).toEqual([]);
    const dropped = await withTenant(b.ctx, (tx) =>
      tx.delete(flowTriggers).where(eq(flowTriggers.flowId, aFlow)).returning(),
    );
    expect(dropped).toEqual([]);
  });

  it('keeps a version and its trigger in the workspace of their flow', async () => {
    // Workspace 2 of the same tenant is visible, but the flow belongs to workspace 1.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(flowVersions).values({
            flowId: aFlow,
            version: 2,
            orgId: a.orgId,
            workspaceId: a.workspaceIds[1],
            definition: {},
            definitionHash: HASH,
            note: 'Wrong workspace',
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(flows).set({ currentVersion: 5 }).where(eq(flows.id, aFlow)),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('never lets anyone change or delete a published version', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(flowVersions).set({ note: 'Rewritten' }).where(eq(flowVersions.flowId, aFlow)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(flowVersions).where(eq(flowVersions.flowId, aFlow))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    await expect(
      pg.psql(`update flow_versions set note = 'Rewritten' where flow_id = '${aFlow}'`, 'postgres'),
    ).rejects.toThrow(/flow versions are immutable/);
  });

  it('never deletes a flow row and never changes its tenant', async () => {
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.delete(flows).where(eq(flows.id, aFlow)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const patch of [
      { workspaceId: a.workspaceIds[1] },
      { orgId: b.orgId },
      { createdBy: null },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.update(flows).set(patch).where(eq(flows.id, aFlow))),
        ),
        JSON.stringify(patch),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('freezes a deleted flow and never moves a published flow back', async () => {
    const id = await publishedFlow(a, a.workspaceIds[0]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(flows).set({ status: 'draft', currentVersion: null }).where(eq(flows.id, id)),
        ),
      ),
    ).toBe(INTEGRITY_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx.update(flows).set({ deletedAt: '2026-12-05T10:00:00.000Z' }).where(eq(flows.id, id)),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(flows).set({ deletedAt: null }).where(eq(flows.id, id)),
        ),
      ),
    ).toBe(INTEGRITY_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.update(flows).set({ name: 'Back' }).where(eq(flows.id, id))),
      ),
    ).toBe(INTEGRITY_VIOLATION);
  });

  it('enforces the flow rules in the database', async () => {
    const ws = a.workspaceIds[0];
    const bad: Partial<typeof flows.$inferInsert>[] = [
      { name: '' },
      { name: 'x'.repeat(101) },
      { description: 'x'.repeat(501) },
      { status: 'active' }, // active without a version
      { status: 'archived' as 'draft' },
      { draftRevision: 0 },
      { draftHash: 'not-a-hash' },
      { draft: [] as unknown as Record<string, unknown> },
      { deletedBy: newId('usr') }, // deleted_by without deleted_at (checked before the FK)
    ];
    for (const patch of bad) {
      const state = await failure(
        withTenant(a.ctx, (tx) => tx.insert(flows).values(flowRow(a, ws, patch))),
      );
      expect(state, JSON.stringify(patch)).toBe(CHECK_VIOLATION);
    }
  });

  it('enforces the trigger rules in the database', async () => {
    const ws = a.workspaceIds[0];
    const base = {
      flowId: aFlow,
      orgId: a.orgId,
      workspaceId: ws,
      version: 1,
      name: 'guest.checkin.early_request',
    };
    const bad: (typeof flowTriggers.$inferInsert)[] = [
      { ...base, kind: 'contract' }, // contract without contract_id
      { ...base, kind: 'event', contractId: newId('ctr') },
      { ...base, kind: 'schedule' }, // schedule without cron
      { ...base, kind: 'event', cron: '0 7 * * *' },
      { ...base, kind: 'event', filter: '' },
      { ...base, kind: 'event', name: '' },
    ];
    for (const row of bad) {
      const state = await failure(
        withTenant(a.ctx, async (tx) => {
          await tx.delete(flowTriggers).where(eq(flowTriggers.flowId, aFlow));
          await tx.insert(flowTriggers).values(row);
        }),
      );
      expect(state, JSON.stringify(row)).toBe(CHECK_VIOLATION);
    }
    // The routing row follows its flow.
    const [count] = await withTenant(a.ctx, (tx) =>
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(flowTriggers)
        .where(eq(flowTriggers.flowId, aFlow)),
    );
    expect(count?.n).toBe(1);
  });

  // Last: its flows stay, and the tests above count the ones made in beforeAll.
  it('lists active schedule flows across tenants for the scheduler, and only them (ADR 0010)', async () => {
    const schedule = async (tenant: Tenant, workspaceId: WorkspaceId) => {
      const flowId = await publishedFlow(tenant, workspaceId);
      await withTenant(tenant.ctx, (tx) =>
        tx
          .update(flowTriggers)
          .set({ kind: 'schedule', name: 'schedule.daily', cron: '0 9 * * *' })
          .where(eq(flowTriggers.flowId, flowId)),
      );
      return flowId;
    };
    const ours = await schedule(a, a.workspaceIds[1]);
    const theirs = await schedule(b, b.workspaceIds[1]);
    const paused = await schedule(a, a.workspaceIds[1]);
    await withTenant(a.ctx, (tx) =>
      tx.update(flows).set({ status: 'paused' }).where(eq(flows.id, paused)),
    );
    const targets = await scheduleTargets();
    expect(targets).toHaveLength(2);
    expect(targets).toEqual(
      expect.arrayContaining([
        { orgId: a.orgId, workspaceId: a.workspaceIds[1], flowId: ours },
        { orgId: b.orgId, workspaceId: b.workspaceIds[1], flowId: theirs },
      ]),
    );
    // The function's flag does not leak: afterwards a tenant still sees only its own rows.
    const seen = await withTenant(a.ctx, (tx) =>
      tx.select({ id: flowTriggers.flowId }).from(flowTriggers),
    );
    expect(seen.map((row) => row.id)).toContain(ours);
    expect(seen.map((row) => row.id)).not.toContain(theirs);
  });
});
