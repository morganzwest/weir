// agent_drafts (D-322, SEC-01): tenant isolation, grants (agent and owner fixed, snapshot
// rewritable), one draft per agent and check constraints. Runs against the real infra/postgres
// image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type AgentId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { agentDrafts, agents, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Agent drafts test' };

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

const SNAPSHOT = {
  kind: 'llm',
  name: 'Front desk',
  purpose: 'Answers guests.',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  systemPrompt: 'Draft prompt.',
  temperature: 0.5,
  maxTokens: 2000,
  dailyBudgetPence: 4000,
  replyStyle: {},
  contracts: [],
  knowledge: [],
  subscribes: [],
};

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

let counter = 0;

async function seed(tenant: Tenant, name: string): Promise<[AgentId, AgentId]> {
  return withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    const out: AgentId[] = [];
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
      await tx.insert(agentDrafts).values({
        agentId,
        orgId: tenant.orgId,
        workspaceId,
        baseVersion: 1,
        snapshot: SNAPSHOT,
      });
      out.push(agentId);
    }
    return out as [AgentId, AgentId];
  });
}

describe('agent_drafts', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  let aAgents: [AgentId, AgentId];
  let bAgents: [AgentId, AgentId];

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    aAgents = await seed(a, 'acme');
    bAgents = await seed(b, 'bravo');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const ids = (ctx: TenantCtx) =>
    withTenant(ctx, async (tx) =>
      (await tx.select({ id: agentDrafts.agentId }).from(agentDrafts)).map((r) => r.id).sort(),
    );

  it('shows a tenant only the drafts of its own workspaces', async () => {
    expect(await ids({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] })).toEqual([aAgents[0]]);
    expect(await ids(a.ctx)).toEqual([...aAgents].sort());
    expect(await ids(b.ctx)).toEqual([...bAgents].sort());
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(agentDrafts).values({
            agentId: newId('ag'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            snapshot: SNAPSHOT,
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(agentDrafts)
        .set({ snapshot: { ...SNAPSHOT, systemPrompt: 'Planted.' } })
        .where(eq(agentDrafts.agentId, aAgents[0]))
        .returning(),
    );
    expect(changed).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(agentDrafts).where(eq(agentDrafts.agentId, aAgents[0])).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('rewrites a snapshot but never the agent, tenant or base version', async () => {
    const saved = await withTenant(a.ctx, (tx) =>
      tx
        .update(agentDrafts)
        .set({ snapshot: { ...SNAPSHOT, temperature: 0.9 } })
        .where(eq(agentDrafts.agentId, aAgents[0]))
        .returning({ id: agentDrafts.agentId }),
    );
    expect(saved).toEqual([{ id: aAgents[0] }]);
    for (const set of [{ agentId: aAgents[1] }, { baseVersion: 9 }, { orgId: b.orgId }]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(agentDrafts).set(set).where(eq(agentDrafts.agentId, aAgents[0])),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('keeps one draft per agent and checks the snapshot', async () => {
    const values = {
      agentId: aAgents[0],
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      snapshot: SNAPSHOT,
    };
    expect(await failure(withTenant(a.ctx, (tx) => tx.insert(agentDrafts).values(values)))).toBe(
      UNIQUE_VIOLATION,
    );
    await withTenant(a.ctx, (tx) =>
      tx.delete(agentDrafts).where(eq(agentDrafts.agentId, aAgents[0])),
    );
    for (const bad of [
      { ...values, snapshot: { ...SNAPSHOT, kind: 'jev' } },
      { ...values, baseVersion: 0 },
    ]) {
      expect(await failure(withTenant(a.ctx, (tx) => tx.insert(agentDrafts).values(bad)))).toBe(
        CHECK_VIOLATION,
      );
    }
  });
});
