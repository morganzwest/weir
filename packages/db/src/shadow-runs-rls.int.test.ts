// shadow_runs (D-320, SEC-01): tenant isolation, grants (identity and thread fixed), check
// constraints and shadow spend counting toward the agent's budget. Runs against the real
// infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentSpendToday } from './agent-spend';
import { closeDatabase, configureDatabase } from './client';
import { type AgentId, newId, type OrgId, type ShadowRunId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { agents, organisations, shadowBatches, shadowRuns, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Shadow runs test' };
const NOW = '2026-12-09T10:00:00.000Z';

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

interface Seeded {
  agentId: AgentId;
  runId: ShadowRunId;
}

const THREAD = [
  { from: 'guest', text: 'The wifi is down.', at: '2026-12-08T23:28:00.000Z', author: null },
  { from: 'team', text: 'Please restart it.', at: '2026-12-09T00:40:00.000Z', author: 'Priya' },
];

let counter = 0;

async function seed(tenant: Tenant, name: string): Promise<[Seeded, Seeded]> {
  return withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    const out: Seeded[] = [];
    for (const [i, workspaceId] of tenant.workspaceIds.entries()) {
      await tx
        .insert(workspaces)
        .values({ id: workspaceId, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
      counter += 1;
      const agentId = newId('ag');
      await tx.insert(agents).values({
        id: agentId,
        orgId: tenant.orgId,
        workspaceId,
        name: `Guest Experience ${counter}`,
        purpose: 'Front line for guest conversations.',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'You are Guest Experience.',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 4000,
      });
      const runId = newId('shr');
      await tx.insert(shadowRuns).values({
        id: runId,
        orgId: tenant.orgId,
        workspaceId,
        agentId,
        ticketId: '20000000013',
        threadId: '9921044',
        portalId: '10000001',
        title: 'Wifi down in flat 4B',
        thread: THREAD,
        total: 1,
        costMicroPence: 3_000_000,
      });
      out.push({ agentId, runId });
    }
    return out as [Seeded, Seeded];
  });
}

describe('shadow_runs', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aRows: [Seeded, Seeded];
  let bRows: [Seeded, Seeded];

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    aRows = await seed(a, 'acme');
    bRows = await seed(b, 'bravo');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const ids = (ctx: TenantCtx) =>
    withTenant(ctx, async (tx) =>
      (await tx.select({ id: shadowRuns.id }).from(shadowRuns)).map((r) => r.id).sort(),
    );

  it('shows a tenant only the runs of its own workspaces', async () => {
    expect(await ids(a1Only())).toEqual([aRows[0].runId]);
    expect(await ids(a.ctx)).toEqual(aRows.map((r) => r.runId).sort());
    expect(await ids(b.ctx)).toEqual(bRows.map((r) => r.runId).sort());
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    const [a1] = aRows;
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(shadowRuns).values({
            id: newId('shr'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            agentId: a1.agentId,
            threadId: '1',
            title: 'Planted',
            thread: THREAD,
            total: 1,
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(shadowRuns)
        .set({ status: 'failed' })
        .where(eq(shadowRuns.id, a1.runId))
        .returning(),
    );
    expect(changed).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(shadowRuns).where(eq(shadowRuns.id, a1.runId)).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('lets the application settle a run but never change its identity or thread', async () => {
    const [a1] = aRows;
    const settled = await withTenant(a.ctx, (tx) =>
      tx
        .update(shadowRuns)
        .set({ status: 'completed', same: 1, results: [], endedAt: NOW })
        .where(eq(shadowRuns.id, a1.runId))
        .returning({ status: shadowRuns.status }),
    );
    expect(settled).toEqual([{ status: 'completed' }]);
    const denied: (() => Promise<unknown>)[] = [
      () =>
        withTenant(a.ctx, (tx) =>
          tx.update(shadowRuns).set({ thread: [] }).where(eq(shadowRuns.id, a1.runId)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx
            .update(shadowRuns)
            .set({ agentId: aRows[1].agentId })
            .where(eq(shadowRuns.id, a1.runId)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx.update(shadowRuns).set({ ticketId: '1' }).where(eq(shadowRuns.id, a1.runId)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx.update(shadowRuns).set({ agentVersion: 3 }).where(eq(shadowRuns.id, a1.runId)),
        ),
    ];
    for (const statement of denied) {
      expect(await failure(statement())).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('checks statuses, references, counts and sizes', async () => {
    const [a1] = aRows;
    const base = {
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      agentId: a1.agentId,
      threadId: '1',
      title: 'Check',
      thread: THREAD,
      total: 1,
    };
    const bad = [
      { ...base, status: 'paused' as never },
      { ...base, threadId: 'abc' },
      { ...base, ticketId: '12a' },
      { ...base, total: 0 },
      { ...base, total: 21 },
      { ...base, same: 2 },
      { ...base, title: '' },
      { ...base, thread: {} as never },
      { ...base, channel: 'fax' as never },
    ];
    for (const values of bad) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.insert(shadowRuns).values({ id: newId('shr'), ...values })),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('D-323: isolates batches, fixes their identity and links runs to them', async () => {
    const [a1] = aRows;
    const batchId = newId('shb');
    const item = { ref: '1', sourceRunId: null, state: 'pending', runId: null, reason: null };
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(shadowBatches).values({
        id: batchId,
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        agentId: a1.agentId,
        agentVersion: 1,
        source: 'tickets',
        title: '1 ticket',
        items: [item],
        total: 1,
      });
      await tx
        .update(shadowBatches)
        .set({ status: 'started', items: [{ ...item, state: 'queued' }] })
        .where(eq(shadowBatches.id, batchId));
    });
    const seen = (ctx: TenantCtx) =>
      withTenant(ctx, async (tx) =>
        (await tx.select({ id: shadowBatches.id }).from(shadowBatches)).map((r) => r.id),
      );
    expect(await seen(a.ctx)).toEqual([batchId]);
    expect(await seen(b.ctx)).toEqual([]);
    expect(await seen(a1Only())).toEqual([batchId]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(shadowBatches).set({ agentVersion: 2 }).where(eq(shadowBatches.id, batchId)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // A run's batch is fixed once written; the count of items must match the total.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(shadowRuns).set({ batchId }).where(eq(shadowRuns.id, a1.runId)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(shadowBatches).values({
            id: newId('shb'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            agentId: a1.agentId,
            source: 'tickets',
            title: '2 tickets',
            items: [item],
            total: 2,
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    const runId = newId('shr');
    await withTenant(a.ctx, (tx) =>
      tx.insert(shadowRuns).values({
        id: runId,
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        agentId: a1.agentId,
        threadId: '77',
        title: 'Batch run',
        thread: THREAD,
        total: 1,
        batchId,
        draftSnapshot: { kind: 'llm' },
      }),
    );
    // Deleting the batch (retention) leaves the run without one.
    await withTenant(a.ctx, (tx) => tx.delete(shadowBatches).where(eq(shadowBatches.id, batchId)));
    const [left] = await withTenant(a.ctx, (tx) =>
      tx.select({ batchId: shadowRuns.batchId }).from(shadowRuns).where(eq(shadowRuns.id, runId)),
    );
    expect(left).toEqual({ batchId: null });
  });

  it('counts shadow runs toward the agent’s spend today', async () => {
    const [, a2] = aRows;
    const spend = await withTenant(a.ctx, (tx) =>
      agentSpendToday(tx, {
        orgId: a.orgId,
        workspaceId: a.workspaceIds[1],
        agentIds: [a2.agentId],
        now: new Date(),
      }),
    );
    expect(spend.get(a2.agentId)?.spentMicroPence).toBe(3_000_000);
  });
});
