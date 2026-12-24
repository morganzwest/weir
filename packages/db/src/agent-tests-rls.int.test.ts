// agent_test_suites, agent_test_cases, agent_test_runs and agent_test_results (D-287 to D-290,
// SEC-01): tenant isolation, grants, check constraints, unique test names, results going with
// their run, and test spend counting toward the agent's budget. Runs against the real
// infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentSpendToday } from './agent-spend';
import { closeDatabase, configureDatabase } from './client';
import {
  type AgentId,
  type AgentTestCaseId,
  type AgentTestRunId,
  newId,
  type OrgId,
  type WorkspaceId,
} from './ids';
import { runMigrations } from './migrate';
import {
  agents,
  agentTestCases,
  agentTestResults,
  agentTestRuns,
  agentTestSuites,
  organisations,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Agent tests test' };
const NOW = '2026-12-08T10:00:00.000Z';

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

interface Seeded {
  agentId: AgentId;
  caseId: AgentTestCaseId;
  runId: AgentTestRunId;
}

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
      const owner = { orgId: tenant.orgId, workspaceId, agentId };
      await tx.insert(agentTestSuites).values({ ...owner, runAfterChange: true });
      const caseId = newId('atc');
      const definition = { message: 'Can I check in early?', expect: { action: 'reply' } };
      await tx
        .insert(agentTestCases)
        .values({ id: caseId, ...owner, name: 'Early check-in', definition });
      const runId = newId('atr');
      await tx.insert(agentTestRuns).values({ id: runId, ...owner, trigger: 'manual', total: 1 });
      await tx.insert(agentTestResults).values({
        testRunId: runId,
        caseId,
        ...owner,
        position: 0,
        name: 'Early check-in',
        definition,
        status: 'passed',
        action: 'answered',
        reply: 'Yes, from 11:00.',
        checks: [{ kind: 'action', label: 'Replies', pass: true, detail: 'The agent replied.' }],
        costMicroPence: 2_500_000,
        startedAt: NOW,
        endedAt: NOW,
      });
      out.push({ agentId, caseId, runId });
    }
    return out as [Seeded, Seeded];
  });
}

describe('agent test tables', () => {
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

  it('shows a tenant only the suites, cases, runs and results of its own workspaces', async () => {
    const read = (ctx: TenantCtx) =>
      withTenant(ctx, async (tx) => ({
        suites: (await tx.select({ id: agentTestSuites.agentId }).from(agentTestSuites)).map(
          (r) => r.id,
        ),
        cases: (await tx.select({ id: agentTestCases.id }).from(agentTestCases)).map((r) => r.id),
        runs: (await tx.select({ id: agentTestRuns.id }).from(agentTestRuns)).map((r) => r.id),
        results: (await tx.select({ id: agentTestResults.testRunId }).from(agentTestResults)).map(
          (r) => r.id,
        ),
      }));
    const [a1] = aRows;
    expect(await read(a1Only())).toEqual({
      suites: [a1.agentId],
      cases: [a1.caseId],
      runs: [a1.runId],
      results: [a1.runId],
    });
    const all = await read(a.ctx);
    expect(all.cases.sort()).toEqual(aRows.map((r) => r.caseId).sort());
    const bAll = await read(b.ctx);
    expect(bAll.runs.sort()).toEqual(bRows.map((r) => r.runId).sort());
    expect(bAll.results.some((id) => aRows.some((r) => r.runId === id))).toBe(false);
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    const [a1] = aRows;
    const owner = { orgId: a.orgId, workspaceId: a.workspaceIds[0], agentId: a1.agentId };
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(agentTestCases).values({
            id: newId('atc'),
            ...owner,
            name: 'Planted test',
            definition: { message: 'Hi', expect: {} },
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx
            .insert(agentTestRuns)
            .values({ id: newId('atr'), ...owner, trigger: 'manual', total: 0 }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(agentTestCases)
        .set({ name: 'Taken over' })
        .where(eq(agentTestCases.id, a1.caseId))
        .returning(),
    );
    expect(changed).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(agentTestRuns).where(eq(agentTestRuns.id, a1.runId)).returning(),
    );
    expect(deleted).toEqual([]);
    const flipped = await withTenant(b.ctx, (tx) =>
      tx
        .update(agentTestSuites)
        .set({ judge: false })
        .where(eq(agentTestSuites.agentId, a1.agentId))
        .returning(),
    );
    expect(flipped).toEqual([]);
  });

  it('lets the application change outcomes and settings but never identities', async () => {
    const [a1] = aRows;
    const run = await withTenant(a.ctx, (tx) =>
      tx
        .update(agentTestRuns)
        .set({ status: 'completed', passed: 1, endedAt: NOW })
        .where(eq(agentTestRuns.id, a1.runId))
        .returning({ status: agentTestRuns.status }),
    );
    expect(run).toEqual([{ status: 'completed' }]);
    // Thunks: each statement starts only when it is awaited, so none rejects unobserved.
    const denied: (() => Promise<unknown>)[] = [
      () =>
        withTenant(a.ctx, (tx) =>
          tx.update(agentTestRuns).set({ trigger: 'change' }).where(eq(agentTestRuns.id, a1.runId)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx.update(agentTestRuns).set({ total: 5 }).where(eq(agentTestRuns.id, a1.runId)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx
            .update(agentTestCases)
            .set({ agentId: aRows[1].agentId })
            .where(eq(agentTestCases.id, a1.caseId)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx
            .update(agentTestResults)
            .set({ definition: { message: 'Changed', expect: {} } })
            .where(eq(agentTestResults.testRunId, a1.runId)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx.delete(agentTestSuites).where(eq(agentTestSuites.agentId, a1.agentId)),
        ),
    ];
    for (const attempt of denied) expect(await failure(attempt())).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('keeps test names unique per agent and statuses well formed', async () => {
    const [a1] = aRows;
    const owner = { orgId: a.orgId, workspaceId: a.workspaceIds[0], agentId: a1.agentId };
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentTestCases).values({
            id: newId('atc'),
            ...owner,
            name: 'EARLY CHECK-IN',
            definition: { message: 'Hi', expect: {} },
          }),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    for (const values of [
      { id: newId('atc'), ...owner, name: 'No', definition: {} },
      { id: newId('atc'), ...owner, name: 'Array definition', definition: [] as never },
    ]) {
      expect(
        await failure(withTenant(a.ctx, (tx) => tx.insert(agentTestCases).values(values))),
      ).toBe(CHECK_VIOLATION);
    }
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(agentTestResults)
            .set({ status: 'maybe' as never })
            .where(eq(agentTestResults.testRunId, a1.runId)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentTestRuns).values({
            id: newId('atr'),
            ...owner,
            trigger: 'manual',
            total: 1,
            passed: 2,
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('counts finished test results toward the agent’s spend today', async () => {
    const [, b2] = bRows;
    const spend = await withTenant(b.ctx, (tx) =>
      agentSpendToday(tx, {
        orgId: b.orgId,
        workspaceId: b.workspaceIds[1],
        agentIds: [b2.agentId],
        now: new Date(NOW),
      }),
    );
    expect(spend.get(b2.agentId)).toEqual({ spentMicroPence: 2_500_000, turns: 0, steps: 0 });
  });

  it('deletes a run’s results with the run (retention)', async () => {
    const [, a2] = aRows;
    await withTenant(a.ctx, (tx) => tx.delete(agentTestRuns).where(eq(agentTestRuns.id, a2.runId)));
    const left = await withTenant(a.ctx, (tx) =>
      tx.select().from(agentTestResults).where(eq(agentTestResults.testRunId, a2.runId)),
    );
    expect(left).toEqual([]);
  });
});
