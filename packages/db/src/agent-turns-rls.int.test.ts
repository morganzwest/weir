// agent_turns (SPEC §10, FR-43, FR-47, SEC-01, D-123): tenant isolation, grants, check constraints,
// the one-turn-per-agent-and-event rule, conversation replies that name their turn, the worker's
// tenant lookup and today's spend. Runs against the real infra/postgres image, roles and
// migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentSpendToday } from './agent-spend';
import { agentTurnTenant } from './agent-turn-tenant';
import { closeDatabase, configureDatabase } from './client';
import {
  type AgentId,
  type AgentTurnId,
  type EventId,
  newId,
  type OrgId,
  type WorkspaceId,
} from './ids';
import { runMigrations } from './migrate';
import {
  agents,
  agentTurns,
  conversationMessages,
  events,
  organisations,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Agent turns test' };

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

interface Fixture {
  workspaceId: WorkspaceId;
  agentId: AgentId;
  eventId: EventId;
  turnId: AgentTurnId;
}

/** An agent, an event and the turn the router queues for them. */
async function queuedTurn(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  options: { agentId?: AgentId; createdAt?: string } = {},
): Promise<Fixture> {
  const agentId = options.agentId ?? newId('ag');
  const eventId = newId('evt');
  const turnId = newId('turn');
  const correlationId = newId('cor');
  await withTenant(tenant.ctx, async (tx) => {
    if (options.agentId) return;
    await tx.insert(agents).values({
      id: agentId,
      orgId: tenant.orgId,
      workspaceId,
      name: `Guest Experience ${agentId.slice(-6)}`,
      purpose: 'Front line for guest conversations.',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      systemPrompt: 'You are Guest Experience.',
      temperature: 0.3,
      maxTokens: 2000,
      dailyBudgetPence: 4000,
    });
  });
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(events).values({
      id: eventId,
      orgId: tenant.orgId,
      workspaceId,
      ts: '2026-12-05T10:00:00.000Z',
      name: 'guest.message.received',
      data: { message: 'Can I check in early?' },
      source: { kind: 'channel', label: 'Web chat' },
      correlationId,
      hop: 0,
      status: 'accepted',
      checks: [],
    });
    await tx.insert(agentTurns).values({
      id: turnId,
      orgId: tenant.orgId,
      workspaceId,
      agentId,
      eventId,
      correlationId,
      conversationId: 'conv-1',
      message: 'Can I check in early?',
      createdAt: options.createdAt ?? '2026-12-05T10:00:00.000Z',
    });
  });
  return { workspaceId, agentId, eventId, turnId };
}

describe('agent_turns', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aT: Fixture;
  let a2T: Fixture;
  let bT: Fixture;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    aT = await queuedTurn(a, a.workspaceIds[0]);
    a2T = await queuedTurn(a, a.workspaceIds[1]);
    bT = await queuedTurn(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the turns of its own workspaces', async () => {
    const ids = (ctx: TenantCtx) =>
      withTenant(ctx, (tx) => tx.select({ id: agentTurns.id }).from(agentTurns));
    expect((await ids(b.ctx)).map((r) => r.id)).toEqual([bT.turnId]);
    expect((await ids(a1Only())).map((r) => r.id)).toEqual([aT.turnId]);
    expect((await ids(a.ctx)).map((r) => r.id).sort()).toEqual([aT.turnId, a2T.turnId].sort());
  });

  it('refuses turns written into another tenant or workspace and hides rows from updates', async () => {
    const row = (tenant: Tenant, fixture: Fixture) => ({
      id: newId('turn'),
      orgId: tenant.orgId,
      workspaceId: fixture.workspaceId,
      agentId: fixture.agentId,
      eventId: newId('evt'),
      correlationId: newId('cor'),
    });
    expect(await failure(withTenant(b.ctx, (tx) => tx.insert(agentTurns).values(row(a, aT))))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(
      await failure(withTenant(a1Only(), (tx) => tx.insert(agentTurns).values(row(a, a2T)))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ status: 'running' })
        .where(eq(agentTurns.id, aT.turnId))
        .returning({ id: agentTurns.id }),
    );
    expect(changed).toEqual([]);
  });

  it('lets the app update the outcome but never delete a turn or move it', async () => {
    await withTenant(a.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ status: 'running', action: 'answered', reply: 'Check-in is from 15:00.' })
        .where(eq(agentTurns.id, aT.turnId)),
    );
    // D-129: the worker records an unpriced model call with the rest of the decision.
    const [marked] = await withTenant(a.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ costMicroPence: 7_200_000, costUnknown: true })
        .where(eq(agentTurns.id, aT.turnId))
        .returning({ costUnknown: agentTurns.costUnknown }),
    );
    expect(marked).toEqual({ costUnknown: true });
    // D-261: the worker records the agent version the turn ran with, a positive number.
    const [versioned] = await withTenant(a.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ agentVersion: 3 })
        .where(eq(agentTurns.id, aT.turnId))
        .returning({ agentVersion: agentTurns.agentVersion }),
    );
    expect(versioned).toEqual({ agentVersion: 3 });
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(agentTurns).set({ agentVersion: 0 }).where(eq(agentTurns.id, aT.turnId)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // D-267: the worker records every tool call of the turn with the decision.
    const calls = [
      {
        contract: 'pms.get_availability',
        version: 1,
        callEventId: null,
        kind: 'connector',
        outcome: 'ok',
      },
    ];
    const [recorded] = await withTenant(a.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ toolCalls: calls })
        .where(eq(agentTurns.id, aT.turnId))
        .returning({ toolCalls: agentTurns.toolCalls }),
    );
    expect(recorded).toEqual({ toolCalls: calls });
    // ADR 0008: the worker stores an undecided turn's tool results; another tenant cannot.
    const setProgress = (ctx: TenantCtx, toolProgress: Record<string, unknown>) =>
      withTenant(ctx, (tx) =>
        tx
          .update(agentTurns)
          .set({ toolProgress })
          .where(eq(agentTurns.id, aT.turnId))
          .returning({ toolProgress: agentTurns.toolProgress }),
      );
    expect(await setProgress(a.ctx, { calls: [] })).toEqual([{ toolProgress: { calls: [] } }]);
    expect(await setProgress(b.ctx, { calls: [1] })).toEqual([]);
    expect(await failure(setProgress(a.ctx, [] as never))).toBe(CHECK_VIOLATION);
    // D-272: the worker writes a reply live and settles it.
    const [streamed] = await withTenant(a.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ streamText: 'Check-in is', streamState: 'writing' })
        .where(eq(agentTurns.id, aT.turnId))
        .returning({ streamState: agentTurns.streamState }),
    );
    expect(streamed).toEqual({ streamState: 'writing' });
    // Another tenant can neither read nor write a reply being written.
    const foreign = await withTenant(b.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ streamText: 'Hijacked', streamState: 'writing' })
        .where(eq(agentTurns.id, aT.turnId))
        .returning({ id: agentTurns.id }),
    );
    expect(foreign).toEqual([]);
    await withTenant(a.ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ streamText: null, streamState: 'done' })
        .where(eq(agentTurns.id, aT.turnId)),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(agentTurns).where(eq(agentTurns.id, aT.turnId))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const set of [
      { agentId: a2T.agentId },
      { eventId: a2T.eventId },
      { correlationId: newId('cor') },
      { conversationId: 'conv-2' },
      { workspaceId: a.workspaceIds[1] },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(agentTurns).set(set).where(eq(agentTurns.id, aT.turnId)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
  });

  it('keeps one turn per agent and event, and the agent in the turn’s workspace', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentTurns).values({
            id: newId('turn'),
            orgId: a.orgId,
            workspaceId: aT.workspaceId,
            agentId: aT.agentId,
            eventId: aT.eventId,
            correlationId: newId('cor'),
          }),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(agentTurns).values({
            id: newId('turn'),
            orgId: a.orgId,
            workspaceId: a.workspaceIds[0],
            agentId: a2T.agentId,
            eventId: aT.eventId,
            correlationId: newId('cor'),
          }),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('checks statuses, outcomes and sizes', async () => {
    const insert = (patch: Partial<typeof agentTurns.$inferInsert>) =>
      withTenant(a.ctx, async (tx) => {
        const eventId = newId('evt');
        await tx.insert(events).values({
          id: eventId,
          orgId: a.orgId,
          workspaceId: aT.workspaceId,
          ts: '2026-12-05T10:00:00.000Z',
          name: 'guest.message.received',
          data: {},
          source: { kind: 'channel', label: 'Web chat' },
          correlationId: newId('cor'),
          hop: 0,
          status: 'accepted',
          checks: [],
        });
        await tx.insert(agentTurns).values({
          id: newId('turn'),
          orgId: a.orgId,
          workspaceId: aT.workspaceId,
          agentId: aT.agentId,
          eventId,
          correlationId: newId('cor'),
          ...patch,
        });
      });
    for (const patch of [
      { status: 'done' as 'completed' },
      { status: 'completed' as const },
      { action: 'answered' as const },
      { status: 'running' as const, action: 'shouted' as 'answered' },
      { intent: 'other' },
      { message: 'x'.repeat(4001) },
      { reply: 'x'.repeat(4001) },
      { contractName: 'Not a name' },
      { contractVersion: 2 },
      { provider: 'acme' },
      { systemPromptHash: 'abc' },
      { tokensIn: -1 },
      { conversationId: '' },
      { retrieved: {} as unknown as unknown[] },
      { toolCalls: {} as unknown as unknown[] },
      { toolCalls: Array.from({ length: 9 }, () => ({ contract: 'pms.x' })) },
      // D-272: known states only, and text only while writing, at most a reply long.
      { streamState: 'typing' as 'writing' },
      { streamText: 'Half', streamState: 'done' as const },
      { streamText: 'Half' },
      { streamText: 'x'.repeat(4001), streamState: 'writing' as const },
    ]) {
      expect(await failure(insert(patch)), JSON.stringify(patch).slice(0, 80)).toBe(
        CHECK_VIOLATION,
      );
    }
  });

  it('stores a reply that names its turn, and refuses one that names a turn and a run', async () => {
    const message = (patch: Partial<typeof conversationMessages.$inferInsert>) => ({
      id: newId('msg'),
      orgId: a.orgId,
      workspaceId: aT.workspaceId,
      conversationId: 'conv-1',
      channel: 'webchat' as const,
      direction: 'outbound' as const,
      body: 'Check-in is from 15:00.',
      sentAt: '2026-12-05T10:00:01.000Z',
      ...patch,
    });
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(conversationMessages)
        .values(message({ turnId: aT.turnId, idempotencyKey: `turn:${aT.turnId}` })),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(conversationMessages).values(message({ turnId: aT.turnId })),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(conversationMessages).values(
            message({
              turnId: aT.turnId,
              runId: newId('run'),
              nodeId: 'n1',
              idempotencyKey: 'k:n1:1',
            }),
          ),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // A turn of another workspace cannot be named.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(conversationMessages)
            .values(message({ turnId: a2T.turnId, idempotencyKey: `turn:${a2T.turnId}` })),
        ),
      ),
    ).toBe(FOREIGN_KEY_VIOLATION);
  });

  it('tells the worker the tenant of exactly one turn', async () => {
    expect(await agentTurnTenant(bT.turnId)).toEqual({
      orgId: b.orgId,
      workspaceId: b.workspaceIds[0],
    });
    expect(await agentTurnTenant(newId('turn'))).toBeNull();
    expect(await agentTurnTenant('turn_x')).toBeNull();
    expect(await agentTurnTenant(`${aT.turnId}' or true --`)).toBeNull();
  });

  it('adds turn costs to agent spend today, in the organisation time zone', async () => {
    const { agentId, workspaceId } = a2T;
    // Yesterday in London does not count; a skipped turn costs nothing and is not a turn.
    const yesterday = await queuedTurn(a, workspaceId, {
      agentId,
      createdAt: '2026-12-04T23:30:00.000Z',
    });
    const skipped = await queuedTurn(a, workspaceId, { agentId });
    await withTenant(a.ctx, async (tx) => {
      await tx
        .update(agentTurns)
        .set({ status: 'completed', action: 'answered', costMicroPence: 2_500_000 })
        .where(eq(agentTurns.id, a2T.turnId));
      await tx
        .update(agentTurns)
        .set({ status: 'completed', action: 'answered', costMicroPence: 9_000_000 })
        .where(eq(agentTurns.id, yesterday.turnId));
      await tx
        .update(agentTurns)
        .set({ status: 'completed', action: 'skipped' })
        .where(eq(agentTurns.id, skipped.turnId));
    });
    const now = new Date('2026-12-05T12:00:00.000Z');
    const spend = await withTenant(a.ctx, (tx) =>
      agentSpendToday(tx, { orgId: a.orgId, workspaceId, agentIds: [agentId, newId('ag')], now }),
    );
    expect(spend.get(agentId)).toEqual({ spentMicroPence: 2_500_000, turns: 1, steps: 0 });
    expect([...spend.values()].at(1)).toEqual({ spentMicroPence: 0, turns: 0, steps: 0 });
  });
});
