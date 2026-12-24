// spend_daily and spend_alert_rules (D-283, D-284, SEC-01): tenant isolation, grants, check
// constraints, spend_alert_orgs(), and the spend alert notice kind on notifications and Teams
// targets. Runs against the real infra/postgres image, roles and migrations. The roll-up and the
// alert check are tested in @weir/core (settings/spend.int.test.ts).

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type AgentId, newId, type OrgId, type SpendAlertRuleId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import {
  agents,
  members,
  notifications,
  notificationTargets,
  organisations,
  spendAlertRules,
  spendDaily,
  users,
  workspaces,
} from './schema';
import { spendAlertOrgs } from './spend-alert-orgs';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Spend test' };
const NOW = '2026-12-08T10:00:00.000Z';
const SEALED = 'cv1.eyJwIjoibG9jYWwtZmlsZSJ9';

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
  agentIds: [AgentId, AgentId];
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceIds: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  return {
    orgId,
    workspaceIds,
    agentIds: [newId('ag'), newId('ag')],
    ctx: { orgId, workspaceIds, actor },
  };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, workspaceId] of tenant.workspaceIds.entries()) {
      await tx
        .insert(workspaces)
        .values({ id: workspaceId, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
      await tx.insert(agents).values({
        id: tenant.agentIds[i] as AgentId,
        orgId: tenant.orgId,
        workspaceId,
        name: `Agent ${i + 1}`,
        purpose: 'Answers guests.',
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        systemPrompt: 'You answer guests.',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 1000,
      });
    }
  });
}

function dailyRow(
  tenant: Tenant,
  index: 0 | 1,
  patch: Partial<typeof spendDaily.$inferInsert> = {},
): typeof spendDaily.$inferInsert {
  return {
    orgId: tenant.orgId,
    workspaceId: tenant.workspaceIds[index],
    day: '2026-12-01',
    agentId: tenant.agentIds[index],
    source: 'turn',
    provider: 'anthropic',
    model: 'claude-haiku-5-5',
    calls: 3,
    tokensIn: 1200,
    tokensOut: 300,
    costMicroPence: 2_160_000,
    computedAt: NOW,
    ...patch,
  };
}

function ruleRow(
  tenant: Tenant,
  index: 0 | 1,
  patch: Partial<typeof spendAlertRules.$inferInsert> = {},
): typeof spendAlertRules.$inferInsert & { id: SpendAlertRuleId } {
  return {
    id: newId('spa'),
    orgId: tenant.orgId,
    workspaceId: tenant.workspaceIds[index],
    kind: 'daily',
    thresholdPence: 5000,
    ...patch,
  };
}

describe('spend tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aRule: SpendAlertRuleId;
  let a2Rule: SpendAlertRuleId;
  let bRule: SpendAlertRuleId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (tenant: Tenant, index: 0 | 1) => {
      const rule = ruleRow(tenant, index, {
        agentId: tenant.agentIds[index],
        kind: 'budget_percent',
        thresholdPence: null,
        percent: 80,
      });
      await withTenant(tenant.ctx, async (tx) => {
        await tx.insert(spendDaily).values(dailyRow(tenant, index));
        await tx.insert(spendAlertRules).values(rule);
      });
      return rule.id;
    };
    aRule = await insert(a, 0);
    a2Rule = await insert(a, 1);
    bRule = await insert(b, 0);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the spend and rules of its own workspaces', async () => {
    const ruleIds = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: spendAlertRules.id }).from(spendAlertRules)))
        .map((r) => r.id)
        .sort();
    expect(await ruleIds(b.ctx)).toEqual([bRule]);
    expect(await ruleIds(a1Only())).toEqual([aRule]);
    expect(await ruleIds(a.ctx)).toEqual([aRule, a2Rule].sort());
    const spendWorkspaces = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) =>
          tx.select({ workspaceId: spendDaily.workspaceId }).from(spendDaily),
        )
      ).map((r) => r.workspaceId);
    expect(await spendWorkspaces(b.ctx)).toEqual([b.workspaceIds[0]]);
    expect(await spendWorkspaces(a1Only())).toEqual([a.workspaceIds[0]]);
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(withTenant(b.ctx, (tx) => tx.insert(spendDaily).values(dailyRow(a, 0)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(withTenant(b.ctx, (tx) => tx.insert(spendAlertRules).values(ruleRow(a, 0)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const paused = await withTenant(b.ctx, (tx) =>
      tx
        .update(spendAlertRules)
        .set({ status: 'paused' })
        .where(eq(spendAlertRules.id, aRule))
        .returning(),
    );
    expect(paused).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(spendDaily).where(eq(spendDaily.orgId, a.orgId)).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('never updates spend rows: the roll-up deletes and inserts them again', async () => {
    expect(await failure(withTenant(a.ctx, (tx) => tx.update(spendDaily).set({ calls: 9 })))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    const removed = await withTenant(a.ctx, (tx) =>
      tx
        .delete(spendDaily)
        .where(eq(spendDaily.workspaceId, a.workspaceIds[1]))
        .returning({ day: spendDaily.day }),
    );
    expect(removed).toEqual([{ day: '2026-12-01' }]);
    await withTenant(a.ctx, (tx) => tx.insert(spendDaily).values(dailyRow(a, 1)));
  });

  it('lets the application change a rule’s condition and firing, never what it watches', async () => {
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(spendAlertRules)
        .set({ percent: 90, status: 'paused', lastPeriod: '2026-12-08', lastFiredAt: NOW })
        .where(eq(spendAlertRules.id, aRule))
        .returning({ percent: spendAlertRules.percent, status: spendAlertRules.status }),
    );
    expect(updated).toEqual([{ percent: 90, status: 'paused' }]);
    for (const set of [
      { agentId: a.agentIds[1] },
      { workspaceId: a.workspaceIds[1] },
      { createdBy: null },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(spendAlertRules).set(set).where(eq(spendAlertRules.id, aRule)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('stores only well-formed rules and spend', async () => {
    const badRules: Partial<typeof spendAlertRules.$inferInsert>[] = [
      { kind: 'weekly' as never },
      { thresholdPence: null },
      { thresholdPence: 0 },
      { thresholdPence: 100_000_001 },
      { percent: 80 },
      // A budget share needs an agent and a percentage, and no amount.
      { kind: 'budget_percent', thresholdPence: null, percent: 80 },
      { kind: 'budget_percent', agentId: a.agentIds[0], thresholdPence: 10, percent: 80 },
      { kind: 'budget_percent', agentId: a.agentIds[0], thresholdPence: null, percent: 101 },
      { status: 'deleted' as never },
      { lastPeriod: 'December' },
    ];
    for (const patch of badRules) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.insert(spendAlertRules).values(ruleRow(a, 0, patch))),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    // The agent must be in the rule's workspace.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(spendAlertRules).values(ruleRow(a, 0, { agentId: a.agentIds[1] })),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    for (const patch of [
      { source: 'embedding' as never },
      { calls: -1 },
      { costMicroPence: -1 },
      { provider: 'x'.repeat(51) },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(spendDaily).values(dailyRow(a, 0, { day: '2026-12-02', ...patch })),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(spendDaily)
            .values(dailyRow(a, 0, { day: '2026-12-03', agentId: a.agentIds[1] })),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('accepts spend alert notifications and Teams channels that hear them', async () => {
    const userId = newId('usr');
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(users).values({ id: userId, name: 'Owner', email: `${userId}@acme.test` });
      await tx.insert(members).values({
        id: newId('mem'),
        orgId: a.orgId,
        userId,
        role: 'owner',
        status: 'active',
      });
      await tx.insert(notifications).values({
        id: newId('ntf'),
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        userId,
        kind: 'spend_alert',
        title: 'Spend alert: Agent 1',
        body: 'Spend today reached £52.10. The alert is set at £50.00 a day.',
        href: `settings/billing?alert=${aRule}`,
        subjectId: aRule,
        dedupeKey: `spend_alert:${aRule}:2026-12-08`,
      });
      await tx.insert(notificationTargets).values({
        id: newId('ntt'),
        orgId: a.orgId,
        workspaceId: a.workspaceIds[0],
        kind: 'teams',
        name: 'Finance channel',
        urlEnc: SEALED,
        urlHost: 'prod-01.westeurope.logic.azure.com',
        kinds: ['approval_needed', 'spend_alert'],
      });
    });
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(notifications).values({
            id: newId('ntf'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            userId,
            kind: 'spend_alert',
            title: 'Spend alert',
            body: '',
            href: 'settings/billing',
            subjectId: aRule,
            dedupeKey: 'spend_alert:x',
          }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('lists the organisations with an active rule for the alert check, as IDs only', async () => {
    await withTenant(b.ctx, (tx) =>
      tx.update(spendAlertRules).set({ status: 'paused' }).where(eq(spendAlertRules.id, bRule)),
    );
    const orgs = await spendAlertOrgs();
    expect(orgs).toContain(a.orgId);
    expect(orgs).not.toContain(b.orgId);
    // The function's flag does not leak: afterwards a tenant still sees only its own rows.
    const seen = await withTenant(b.ctx, (tx) =>
      tx.select({ id: spendAlertRules.id }).from(spendAlertRules),
    );
    expect(seen.map((r) => r.id)).toEqual([bRule]);
  });
});
