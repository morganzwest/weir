// agents, agent_knowledge and agent_subscriptions (SPEC §10, FR-40, SEC-01, D-12, D-120): tenant
// isolation, grants, check constraints, the soft-delete guard, unique names and the foreign key
// that agent_contracts gains. Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type AgentId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import {
  agentContracts,
  agentKnowledge,
  agentSubscriptions,
  agents,
  contracts,
  contractVersions,
  knowledgeSources,
  organisations,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Agent tables test' };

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

function agentRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof agents.$inferInsert> = {},
): typeof agents.$inferInsert & { id: AgentId } {
  return {
    id: newId('ag'),
    orgId: tenant.orgId,
    workspaceId,
    name: `Guest Experience ${Math.random().toString(36).slice(2, 8)}`,
    purpose: 'Front line for guest conversations.',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    systemPrompt: 'You are Guest Experience.',
    temperature: 0.3,
    maxTokens: 2000,
    dailyBudgetPence: 4000,
    ...patch,
  };
}

/** An agent with one knowledge source and one subscription, as the service writes them. */
async function agentWithLinks(tenant: Tenant, workspaceId: WorkspaceId): Promise<AgentId> {
  const row = agentRow(tenant, workspaceId);
  const sourceId = newId('ks');
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(agents).values(row);
    // T3.6 (D-121) points agent_knowledge at a source of the same workspace.
    await tx
      .insert(knowledgeSources)
      .values({ id: sourceId, orgId: tenant.orgId, workspaceId, name: 'House rules' });
    await tx.insert(agentKnowledge).values({
      agentId: row.id,
      sourceId,
      orgId: tenant.orgId,
      workspaceId,
    });
    await tx.insert(agentSubscriptions).values({
      agentId: row.id,
      eventName: 'guest.message.received',
      orgId: tenant.orgId,
      workspaceId,
    });
  });
  return row.id;
}

describe('agent tables', () => {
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
    aAgent = await agentWithLinks(a, a.workspaceIds[0]);
    a2Agent = await agentWithLinks(a, a.workspaceIds[1]);
    bAgent = await agentWithLinks(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the agents, knowledge and subscriptions of its own workspaces', async () => {
    const tables = [
      [agents, agents.id],
      [agentKnowledge, agentKnowledge.agentId],
      [agentSubscriptions, agentSubscriptions.agentId],
    ] as const;
    for (const [table, column] of tables) {
      const seenB = await withTenant(b.ctx, (tx) => tx.select({ id: column }).from(table));
      expect(seenB.map((r) => r.id)).toEqual([bAgent]);
      const seenA1 = await withTenant(a1Only(), (tx) => tx.select({ id: column }).from(table));
      expect(seenA1.map((r) => r.id)).toEqual([aAgent]);
      const seenA = await withTenant(a.ctx, (tx) => tx.select({ id: column }).from(table));
      expect(seenA.map((r) => r.id).sort()).toEqual([aAgent, a2Agent].sort());
    }
  });

  it('refuses writes into another tenant or workspace', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(agents).values(agentRow(a, a.workspaceIds[0]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) => tx.insert(agents).values(agentRow(a, a.workspaceIds[1]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(agentSubscriptions).values({
            agentId: aAgent,
            eventName: 'guest.other.event',
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
          }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const paused = await withTenant(b.ctx, (tx) =>
      tx
        .update(agents)
        .set({ status: 'paused' })
        .where(eq(agents.id, aAgent))
        .returning({ id: agents.id }),
    );
    expect(paused).toEqual([]);
    for (const table of [agentKnowledge, agentSubscriptions]) {
      const removed = await withTenant(b.ctx, (tx) =>
        tx.delete(table).where(eq(table.agentId, aAgent)).returning(),
      );
      expect(removed).toEqual([]);
    }
  });

  it('keeps knowledge, subscriptions and contract grants in the workspace of their agent', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentKnowledge).values({
            agentId: aAgent,
            sourceId: newId('ks'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[1],
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentSubscriptions).values({
            agentId: aAgent,
            eventName: 'guest.other.event',
            orgId: a.orgId,
            workspaceId: a.workspaceIds[1],
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('grants contracts only to agents that exist in the contract workspace', async () => {
    const ws = a.workspaceIds[0];
    const contractId = newId('ctr');
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(contracts).values({
        id: contractId,
        orgId: a.orgId,
        workspaceId: ws,
        name: 'guest.issue.report',
        currentVersion: 1,
        risk: 'low',
        approvalPolicy: 'None',
      });
      await tx.insert(contractVersions).values({
        contractId,
        version: 1,
        orgId: a.orgId,
        workspaceId: ws,
        title: 'Report a fault',
        fields: [{ name: 'unit', type: 'string', required: true, description: '' }],
        jsonSchema: { type: 'object' },
        schemaHash: 'c'.repeat(64),
        note: 'First version',
      });
    });
    const grant = (agentId: AgentId) =>
      withTenant(a.ctx, (tx) =>
        tx.insert(agentContracts).values({ agentId, contractId, orgId: a.orgId, workspaceId: ws }),
      );
    expect(await failure(grant(newId('ag')))).toBe(FOREIGN_KEY_VIOLATION);
    expect(await failure(grant(a2Agent))).toBe(FOREIGN_KEY_VIOLATION);
    await grant(aAgent);
  });

  it('keeps names unique among the agents of a workspace that are not deleted', async () => {
    const ws = a.workspaceIds[0];
    const first = agentRow(a, ws, { name: 'Operations Policy' });
    await withTenant(a.ctx, (tx) => tx.insert(agents).values(first));
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agents).values(agentRow(a, ws, { name: 'operations policy' })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    // Another workspace may reuse it.
    await withTenant(a.ctx, (tx) =>
      tx.insert(agents).values(agentRow(a, a.workspaceIds[1], { name: 'Operations Policy' })),
    );
    // A deleted agent frees its name (D-12).
    await withTenant(a.ctx, (tx) =>
      tx.update(agents).set({ deletedAt: new Date().toISOString() }).where(eq(agents.id, first.id)),
    );
    await withTenant(a.ctx, (tx) =>
      tx.insert(agents).values(agentRow(a, ws, { name: 'Operations Policy' })),
    );
  });

  it('never deletes an agent, moves it or changes it once deleted', async () => {
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.delete(agents).where(eq(agents.id, aAgent)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const patch of [
      { workspaceId: a.workspaceIds[1] },
      { orgId: b.orgId },
      { createdBy: null },
      { id: newId('ag') },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.update(agents).set(patch).where(eq(agents.id, aAgent))),
        ),
        JSON.stringify(patch),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    const gone = agentRow(a, a.workspaceIds[0]);
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(agents).values(gone);
      await tx
        .update(agents)
        .set({ deletedAt: new Date().toISOString() })
        .where(eq(agents.id, gone.id));
    });
    for (const patch of [{ status: 'paused' as const }, { deletedAt: null }]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) => tx.update(agents).set(patch).where(eq(agents.id, gone.id))),
        ),
        JSON.stringify(patch),
      ).toBe(INTEGRITY_VIOLATION);
    }
    await expect(
      pg.psql(
        `update agents set workspace_id = '${a.workspaceIds[1]}' where id = '${aAgent}'`,
        'postgres',
      ),
    ).rejects.toThrow(/immutable/);
    // Join rows are inserted and deleted, never updated.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(agentSubscriptions)
            .set({ eventName: 'guest.renamed.event' })
            .where(eq(agentSubscriptions.agentId, aAgent)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('enforces the agent rules in the database', async () => {
    const ws = a.workspaceIds[0];
    const bad: Partial<typeof agents.$inferInsert>[] = [
      { name: 'Ab' },
      { purpose: '' },
      { provider: 'cohere' },
      { model: '' },
      { systemPrompt: '' },
      { temperature: 1.5 },
      { temperature: -0.1 },
      { maxTokens: 255 },
      { maxTokens: 32001 },
      { dailyBudgetPence: 99 },
      { maxToolCalls: 0 },
      { maxToolCalls: 9 },
      { status: 'archived' as 'paused' },
      { deletedBy: newId('usr') },
    ];
    for (const patch of bad) {
      expect(
        await failure(withTenant(a.ctx, (tx) => tx.insert(agents).values(agentRow(a, ws, patch)))),
        JSON.stringify(patch),
      ).toMatch(new RegExp(`${CHECK_VIOLATION}|${FOREIGN_KEY_VIOLATION}`));
    }
    // D-267: the Configuration tab sets the tool calls per turn (default 3).
    const [limit] = await withTenant(a.ctx, (tx) =>
      tx
        .update(agents)
        .set({ maxToolCalls: 5 })
        .where(eq(agents.id, aAgent))
        .returning({ maxToolCalls: agents.maxToolCalls }),
    );
    expect(limit).toEqual({ maxToolCalls: 5 });
    for (const eventName of ['NoDots', 'guest..message', 'Guest.Message']) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx
              .insert(agentSubscriptions)
              .values({ agentId: aAgent, eventName, orgId: a.orgId, workspaceId: ws }),
          ),
        ),
        eventName,
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('keeps a Jev without model settings, an LLM agent without rules, and the kind fixed (D-257)', async () => {
    const ws = a.workspaceIds[0];
    const jev = (patch: Partial<typeof agents.$inferInsert> = {}) =>
      agentRow(a, ws, {
        kind: 'jev',
        provider: null,
        model: null,
        systemPrompt: null,
        temperature: null,
        maxTokens: null,
        dailyBudgetPence: null,
        jevRules: { rules: [], otherwise: null },
        ...patch,
      });
    const row = jev();
    await withTenant(a.ctx, (tx) => tx.insert(agents).values(row));
    // Every other tenant still cannot see it.
    expect(
      await withTenant(b.ctx, (tx) => tx.select().from(agents).where(eq(agents.id, row.id))),
    ).toEqual([]);
    const bad: Partial<typeof agents.$inferInsert>[] = [
      { provider: 'anthropic' },
      { model: 'claude-sonnet-5-5' },
      { systemPrompt: 'You are a Jev.' },
      { temperature: 0.3 },
      { maxTokens: 2000 },
      { dailyBudgetPence: 1000 },
      { jevRules: null },
      { jevRules: [] as unknown as Record<string, unknown> },
      { kind: 'robot' as 'jev' },
    ];
    for (const patch of bad) {
      expect(
        await failure(withTenant(a.ctx, (tx) => tx.insert(agents).values(jev(patch)))),
        JSON.stringify(patch),
      ).toBe(CHECK_VIOLATION);
    }
    for (const patch of [{ jevRules: { rules: [], otherwise: null } }, { provider: null }]) {
      expect(
        await failure(withTenant(a.ctx, (tx) => tx.insert(agents).values(agentRow(a, ws, patch)))),
        JSON.stringify(patch),
      ).toBe(CHECK_VIOLATION);
    }
    // The rules can change; the kind cannot.
    await withTenant(a.ctx, (tx) =>
      tx
        .update(agents)
        .set({ jevRules: { rules: [], otherwise: { kind: 'nothing' } } })
        .where(eq(agents.id, row.id)),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(agents).set({ kind: 'llm' }).where(eq(agents.id, row.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });
});
