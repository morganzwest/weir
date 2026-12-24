// conversation_claims and the agents routing columns (D-355, SEC-01): tenant isolation, grants
// and check constraints. Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { type AgentId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { agents, conversationClaims, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Claims test' };
const NOW = '2026-12-14T10:00:00.000Z';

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
const RLS_VIOLATION = '42501';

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

async function seed(tenant: Tenant, name: string): Promise<AgentId[]> {
  const ids: AgentId[] = [];
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, workspaceId] of tenant.workspaceIds.entries()) {
      await tx
        .insert(workspaces)
        .values({ id: workspaceId, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
      const id = newId('ag');
      await tx.insert(agents).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        name: `Guest desk ${i + 1}`,
        purpose: 'Front line for guest conversations.',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'You are the guest desk.',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 4000,
      });
      ids.push(id);
    }
  });
  return ids;
}

const claimRow = (tenant: Tenant, i: 0 | 1, agentId: AgentId, conversationId: string) => ({
  workspaceId: tenant.workspaceIds[i],
  orgId: tenant.orgId,
  conversationId,
  agentId,
  lastTurnAt: NOW,
});

describe('conversation claims', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  let aAgents: AgentId[];
  let bAgents: AgentId[];

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    aAgents = await seed(a, 'acme');
    bAgents = await seed(b, 'bravo');
    await withTenant(a.ctx, async (tx) => {
      await tx
        .insert(conversationClaims)
        .values([
          claimRow(a, 0, aAgents[0] as AgentId, 'hubspot-1-10'),
          claimRow(a, 1, aAgents[1] as AgentId, 'hubspot-1-11'),
        ]);
    });
    await withTenant(b.ctx, (tx) =>
      tx.insert(conversationClaims).values(claimRow(b, 0, bAgents[0] as AgentId, 'hubspot-2-10')),
    );
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const conversations = (ctx: TenantCtx) =>
    withTenant(ctx, (tx) =>
      tx.select({ id: conversationClaims.conversationId }).from(conversationClaims),
    ).then((rows) => rows.map((r) => r.id).sort());

  it('shows a tenant only the claims of its own workspaces', async () => {
    expect(await conversations(b.ctx)).toEqual(['hubspot-2-10']);
    expect(await conversations({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] })).toEqual([
      'hubspot-1-10',
    ]);
    expect(await conversations(a.ctx)).toEqual(['hubspot-1-10', 'hubspot-1-11']);
  });

  it('refuses claims in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx
            .insert(conversationClaims)
            .values(claimRow(a, 0, aAgents[0] as AgentId, 'hubspot-1-99')),
        ),
      ),
    ).toBe(RLS_VIOLATION);
    const moved = await withTenant(b.ctx, (tx) =>
      tx
        .update(conversationClaims)
        .set({ lastTurnAt: NOW })
        .where(eq(conversationClaims.conversationId, 'hubspot-1-10'))
        .returning(),
    );
    expect(moved).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx
        .delete(conversationClaims)
        .where(eq(conversationClaims.conversationId, 'hubspot-1-10'))
        .returning(),
    );
    expect(deleted).toEqual([]);
    expect(await conversations(a.ctx)).toEqual(['hubspot-1-10', 'hubspot-1-11']);
  });

  it('keeps a claim inside its agent’s workspace', async () => {
    // The agent of workspace 2 cannot hold a conversation of workspace 1 (composite foreign key).
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(conversationClaims)
            .values(claimRow(a, 0, aAgents[1] as AgentId, 'hubspot-1-12')),
        ),
      ),
    ).toBe('23503');
  });

  it('lets the app move a claim, but never its tenant or conversation', async () => {
    await withTenant(a.ctx, (tx) =>
      tx
        .update(conversationClaims)
        .set({ lastTurnAt: '2026-12-14T11:00:00.000Z' })
        .where(eq(conversationClaims.conversationId, 'hubspot-1-10')),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(conversationClaims)
            .set({ conversationId: 'hubspot-1-13' })
            .where(eq(conversationClaims.conversationId, 'hubspot-1-10')),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('checks the routing columns on agents', async () => {
    const set = (patch: Partial<typeof agents.$inferInsert>) =>
      withTenant(a.ctx, (tx) =>
        tx
          .update(agents)
          .set(patch)
          .where(eq(agents.id, aAgents[0] as AgentId)),
      );
    await set({ inboxKeys: ['hubspot:123:456'], takesTurns: true, turnPriority: 5 });
    expect(await failure(set({ inboxKeys: ['webchat'] }))).toBe(CHECK_VIOLATION);
    expect(await failure(set({ turnPriority: 0 }))).toBe(CHECK_VIOLATION);
    expect(await failure(set({ turnPriority: 1000 }))).toBe(CHECK_VIOLATION);
    const [row] = await withTenant(a.ctx, (tx) =>
      tx
        .select({ inboxKeys: agents.inboxKeys, takesTurns: agents.takesTurns })
        .from(agents)
        .where(eq(agents.id, aAgents[0] as AgentId)),
    );
    expect(row).toEqual({ inboxKeys: ['hubspot:123:456'], takesTurns: true });
  });
});
