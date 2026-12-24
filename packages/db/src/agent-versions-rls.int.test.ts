// agent_versions (D-261, SEC-01): tenant isolation, immutability (insert and select only), the
// check constraints on what made a version, and the foreign keys that keep a version and the agent
// it was copied from in the agent's workspace. Runs against the real infra/postgres image, roles
// and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type AgentId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { agents, agentVersions, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Agent versions test' };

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

const SNAPSHOT = {
  kind: 'llm',
  name: 'Front desk',
  purpose: 'Answers guests.',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  systemPrompt: 'You are Front desk.',
  temperature: 0.3,
  maxTokens: 2000,
  dailyBudgetPence: 1000,
  replyStyle: {},
  contracts: [],
  knowledge: [],
  subscribes: [],
};

/** An agent with version 1, as the agents service writes them. */
async function agentWithVersion(tenant: Tenant, workspaceId: WorkspaceId): Promise<AgentId> {
  const id = newId('ag');
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(agents).values({
      id,
      orgId: tenant.orgId,
      workspaceId,
      name: `Front desk ${id.slice(-6)}`,
      purpose: 'Answers guests.',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      systemPrompt: 'You are Front desk.',
      temperature: 0.3,
      maxTokens: 2000,
      dailyBudgetPence: 1000,
    });
    await tx.insert(agentVersions).values({
      agentId: id,
      version: 1,
      orgId: tenant.orgId,
      workspaceId,
      snapshot: SNAPSHOT,
      change: 'created',
    });
  });
  return id;
}

describe('agent_versions', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aAgent: AgentId;
  let a2Agent: AgentId;
  let bAgent: AgentId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    aAgent = await agentWithVersion(a, a.workspaceIds[0]);
    a2Agent = await agentWithVersion(a, a.workspaceIds[1]);
    bAgent = await agentWithVersion(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const version = (
    tenant: Tenant,
    workspaceId: WorkspaceId,
    agentId: AgentId,
    patch: Partial<typeof agentVersions.$inferInsert> = {},
  ): typeof agentVersions.$inferInsert => ({
    agentId,
    version: 2,
    orgId: tenant.orgId,
    workspaceId,
    snapshot: SNAPSHOT,
    change: 'configuration',
    ...patch,
  });

  it('shows a tenant only the versions of its own workspaces', async () => {
    const seen = (ctx: TenantCtx) =>
      withTenant(ctx, (tx) => tx.select({ id: agentVersions.agentId }).from(agentVersions));
    expect((await seen(b.ctx)).map((r) => r.id)).toEqual([bAgent]);
    expect((await seen(a1Only())).map((r) => r.id)).toEqual([aAgent]);
    expect((await seen(a.ctx)).map((r) => r.id).sort()).toEqual([aAgent, a2Agent].sort());
    // No tenant settings: nothing at all.
    const none = await pg.psql('select count(*) from agent_versions', 'weir_app');
    expect(Number(none)).toBe(0);
  });

  it('refuses versions written into another tenant or workspace', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(agentVersions).values(version(a, a.workspaceIds[0], aAgent)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) =>
          tx.insert(agentVersions).values(version(a, a.workspaceIds[1], a2Agent)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // An agent of another workspace of the same organisation is not this workspace's agent.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentVersions).values(version(a, a.workspaceIds[0], a2Agent)),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('never changes or deletes a version', async () => {
    for (const run of [
      () =>
        withTenant(a.ctx, (tx) =>
          tx
            .update(agentVersions)
            .set({ note: 'Rewritten' })
            .where(eq(agentVersions.agentId, aAgent)),
        ),
      () =>
        withTenant(a.ctx, (tx) =>
          tx.delete(agentVersions).where(eq(agentVersions.agentId, aAgent)),
        ),
    ]) {
      expect(await failure(run())).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('numbers versions once per agent and checks what made each one', async () => {
    const ws = a.workspaceIds[0];
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentVersions).values(version(a, ws, aAgent, { version: 1 })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    for (const patch of [
      { version: 0 },
      { change: 'renamed' as never },
      { snapshot: [] as never },
      { note: '' },
      { note: 'x'.repeat(501) },
      // A restore names an earlier version; nothing else names one.
      { change: 'restored' as const },
      { change: 'restored' as const, restoredFrom: 2 },
      { restoredFrom: 1 },
      // Only a copy names its source, which is another agent, at version 1.
      { change: 'duplicated' as const, version: 1 },
      { sourceAgentId: newId('ag') },
      { change: 'duplicated' as const, sourceAgentId: aAgent, version: 1 },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.insert(agentVersions).values(version(a, ws, aAgent, patch))),
        ),
        JSON.stringify(patch),
      ).toBe(CHECK_VIOLATION);
    }
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(agentVersions)
        .values(version(a, ws, aAgent, { change: 'restored', restoredFrom: 1, note: 'Back' })),
    );
  });

  it('keeps the source of a copy in the copy’s workspace', async () => {
    const copy = await agentWithVersion(a, a.workspaceIds[0]);
    const sourceRow = (source: AgentId) =>
      version(a, a.workspaceIds[0], copy, {
        version: 1,
        change: 'duplicated',
        sourceAgentId: source,
      });
    // Replace the copy's first version with one that names its source (as a fresh copy would).
    await pg.psql(`delete from agent_versions where agent_id = '${copy}'`, 'postgres');
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(agentVersions).values(sourceRow(a2Agent)))),
    ).toBe(FOREIGN_KEY_VIOLATION);
    await withTenant(a.ctx, (tx) => tx.insert(agentVersions).values(sourceRow(aAgent)));
  });
});
