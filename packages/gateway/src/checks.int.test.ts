// The T4.4 gateway checks through gateway.publish() against the real infra/postgres image (SPEC
// FR-22 #4, #5 and #7, D-123, D-131): per-source and workspace token buckets, the token given back
// when the workspace refuses, the atomic take under concurrency without the workspace lock, the
// Agent chain count over a correlation, and the Budget day in the organisation's time zone.

import {
  type AgentId,
  type ApiKeyId,
  type CorrelationId,
  closeDatabase,
  configureDatabase,
  type EventId,
  newId,
  type OrgId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type ContractField, contractJsonSchema, RateLimited } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { contractSchemaHash } from './contracts/validator';
import { blockedError, publish } from './publish';
import { takeToken } from './rate-bucket';
import { insertDefaultPolicy } from './store';
import type { GatewayDeps, PublishInput, PublishResult } from './types';

const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const deps: GatewayDeps = { clock };
const NAME = 'maintenance.ticket.create';
const FIELDS: ContractField[] = [
  { name: 'room', type: 'string', required: true, description: 'Room number' },
];

interface Tenant {
  orgId: OrgId;
  userId: UserId;
  ws: WorkspaceId;
  ctx: TenantCtx;
}

let pg: TestPostgres;

async function makeTenant(name: string, timeZone = 'Europe/London'): Promise<Tenant> {
  const orgId = newId('org');
  const userId = newId('usr');
  const ws = newId('ws');
  const ctx: TenantCtx = {
    orgId,
    workspaceIds: [ws],
    userId,
    actor: { kind: 'human', id: userId, label: 'Sam Tester' },
  };
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug, time_zone) values (${orgId}, ${name}, ${`${name}-${orgId}`}, ${timeZone})`,
    );
    await tx.execute(
      sql`insert into workspaces (id, org_id, name) values (${ws}, ${orgId}, 'Production')`,
    );
    await insertDefaultPolicy(tx, { orgId, workspaceId: ws });
  });
  return { orgId, userId, ws, ctx };
}

async function setPolicy(t: Tenant, patch: Partial<typeof schema.policies.$inferInsert>) {
  await withTenant(t.ctx, (tx) =>
    tx.update(schema.policies).set(patch).where(eq(schema.policies.workspaceId, t.ws)),
  );
}

/** An active contract granted to new agents, one per label. */
async function agentsWithContract(t: Tenant, labels: string[]): Promise<AgentId[]> {
  const contractId = newId('ctr');
  const ids = labels.map(() => newId('ag'));
  await withTenant(t.ctx, async (tx) => {
    await tx.insert(schema.contracts).values({
      id: contractId,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: NAME,
      currentVersion: 1,
      risk: 'low',
      approvalPolicy: 'None',
      status: 'active',
    });
    const jsonSchema = contractJsonSchema(NAME, FIELDS);
    await tx.insert(schema.contractVersions).values({
      contractId,
      version: 1,
      orgId: t.orgId,
      workspaceId: t.ws,
      title: 'Create a maintenance ticket',
      fields: FIELDS,
      jsonSchema: jsonSchema as unknown as Record<string, unknown>,
      schemaHash: contractSchemaHash(jsonSchema),
      note: 'First version',
    });
    for (const [i, id] of ids.entries()) {
      await tx.insert(schema.agents).values({
        id,
        orgId: t.orgId,
        workspaceId: t.ws,
        name: labels[i] ?? 'Agent',
        purpose: 'Handles maintenance.',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'You are a test agent.',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 4000,
      });
      await tx
        .insert(schema.agentContracts)
        .values({ agentId: id, contractId, orgId: t.orgId, workspaceId: t.ws });
    }
  });
  return ids;
}

function asAgent(t: Tenant, agentId: AgentId, patch: Partial<PublishInput> = {}): PublishInput {
  return {
    workspaceId: t.ws,
    name: NAME,
    data: { room: '214' },
    source: { kind: 'agent', id: agentId, label: 'Agent' },
    principal: { kind: 'internal', service: 'agent', id: agentId, workspaceId: t.ws },
    idempotencyBasis: { kind: 'agent', triggerEventId: newId('evt'), contractName: NAME },
    ...patch,
  };
}

function human(t: Tenant, patch: Partial<PublishInput> = {}): PublishInput {
  return {
    workspaceId: t.ws,
    name: 'guest.checkin.requested',
    data: {},
    source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
    principal: { kind: 'session', userId: t.userId },
    ...patch,
  };
}

async function insertKey(t: Tenant): Promise<ApiKeyId> {
  const id = newId('key');
  await withTenant(t.ctx, (tx) =>
    tx.insert(schema.apiKeys).values({
      id,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: 'Integration',
      prefix: `cdt_${id.slice(-8)}`,
      secretHash: 'c'.repeat(64),
      scopes: ['events:write'],
    }),
  );
  return id;
}

function asKey(t: Tenant, keyId: ApiKeyId): PublishInput {
  return {
    workspaceId: t.ws,
    name: 'pms.booking.created',
    data: {},
    source: { kind: 'api', id: keyId, label: 'API key' },
    principal: { kind: 'api_key', keyId, workspaceId: t.ws, via: 'api' },
  };
}

const check = (result: PublishResult, k: string) => result.checks.find((c) => c.k === k);

async function tokens(t: Tenant, key: string): Promise<number | undefined> {
  const [row] = await withTenant(t.ctx, (tx) =>
    tx
      .select({ tokens: schema.rateBuckets.tokens })
      .from(schema.rateBuckets)
      .where(and(eq(schema.rateBuckets.workspaceId, t.ws), eq(schema.rateBuckets.key, key))),
  );
  return row?.tokens;
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl, poolMax: 25 });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

beforeEach(() => {
  clock.set('2026-12-05T10:00:00.000Z');
});

describe('Rate limit: token buckets per source and per workspace (FR-22 #5, D-131)', () => {
  it('limits each API key on its own and leaves other keys and people alone', async () => {
    const t = await makeTenant('perkey');
    await setPolicy(t, { rateLimit: 10, sourceRateLimit: 2 });
    const [a, b] = [await insertKey(t), await insertKey(t)];

    const first = await publish(t.ctx, asKey(t, a), deps);
    expect(check(first, 'Rate limit')).toEqual({
      k: 'Rate limit',
      ok: true,
      d: '9 of 10 left this minute; 1 of 2 left for this API key',
    });
    expect(first.rateLimit).toEqual({
      limit: 2,
      remaining: 1,
      resetSeconds: 30,
      retryAfterSeconds: null,
    });
    expect((await publish(t.ctx, asKey(t, a), deps)).accepted).toBe(true);

    const third = await publish(t.ctx, asKey(t, a), deps);
    expect(third.accepted).toBe(false);
    expect(third.event.reason).toBe('Rate limit reached for this API key: 2 events per minute');
    expect(check(third, 'Rate limit')).toEqual({
      k: 'Rate limit',
      ok: false,
      d: 'No capacity left for this API key: 2 events per minute. Try again in 30 s',
    });
    const error = blockedError(third);
    expect(error).toBeInstanceOf(RateLimited);
    expect(error.toProblemDetails()).toMatchObject({ status: 429, retryAfter: 30 });
    // The refused event did not reach the workspace bucket.
    expect(await tokens(t, 'workspace')).toBe(8);

    expect((await publish(t.ctx, asKey(t, b), deps)).accepted).toBe(true);
    expect((await publish(t.ctx, human(t), deps)).accepted).toBe(true);

    // Half a minute later the key has one token again.
    clock.advance(30_000);
    expect((await publish(t.ctx, asKey(t, a), deps)).accepted).toBe(true);
  });

  it('gives the source token back when the workspace bucket refuses', async () => {
    const t = await makeTenant('refund');
    await setPolicy(t, { rateLimit: 2, sourceRateLimit: 5 });
    const key = await insertKey(t);
    expect((await publish(t.ctx, asKey(t, key), deps)).accepted).toBe(true);
    expect((await publish(t.ctx, human(t), deps)).accepted).toBe(true);

    const refused = await publish(t.ctx, asKey(t, key), deps);
    expect(refused.event.reason).toBe('Rate limit reached: 2 events per minute');
    expect(check(refused, 'Rate limit')?.d).toBe(
      'No capacity left: 2 events per minute. Try again in 30 s',
    );
    expect(await tokens(t, `api_key:${key}`)).toBe(4);
    expect(await tokens(t, 'workspace')).toBe(0);
  });

  it('applies a lowered limit at once', async () => {
    const t = await makeTenant('lowered');
    expect((await publish(t.ctx, human(t), deps)).accepted).toBe(true);
    expect(await tokens(t, 'workspace')).toBe(599);
    await setPolicy(t, { rateLimit: 1 });
    // 599 tokens are capped at the new capacity of 1, which this event takes.
    const capped = await publish(t.ctx, human(t), deps);
    expect(check(capped, 'Rate limit')?.d).toBe('0 of 1 left this minute');
    expect((await publish(t.ctx, human(t), deps)).accepted).toBe(false);
  });

  it('never grants more tokens than the bucket holds to concurrent takers, even without the workspace lock', async () => {
    const t = await makeTenant('racebucket');
    const now = new Date('2026-12-05T10:00:00.000Z');
    const takers = Array.from({ length: 20 }, () =>
      withTenant(t.ctx, (tx) =>
        takeToken(tx, { orgId: t.orgId, workspaceId: t.ws }, { key: 'workspace', limit: 7 }, now),
      ),
    );
    const results = await Promise.all(takers);
    expect(results.filter((r) => r.granted)).toHaveLength(7);
    expect(results.filter((r) => !r.granted).every((r) => r.tokens === 0)).toBe(true);
    expect(await tokens(t, 'workspace')).toBe(0);
  });

  it('never accepts more than one source allows when its events race', async () => {
    const t = await makeTenant('racekey');
    await setPolicy(t, { rateLimit: 100, sourceRateLimit: 4 });
    const key = await insertKey(t);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => publish(t.ctx, asKey(t, key), deps)),
    );
    expect(results.filter((r) => r.accepted)).toHaveLength(4);
    expect(await tokens(t, 'workspace')).toBe(96);
  });
});

describe('Agent chain (FR-22 #7, D-131)', () => {
  it('refuses the agent that would take a correlation past maxAgents', async () => {
    const t = await makeTenant('chain');
    await setPolicy(t, { maxAgents: 2 });
    const [a, b, c] = (await agentsWithContract(t, ['Concierge', 'Maintenance', 'Billing'])) as [
      AgentId,
      AgentId,
      AgentId,
    ];

    const origin = await publish(t.ctx, human(t), deps);
    const fromA = await publish(
      t.ctx,
      asAgent(t, a, { causationId: origin.event.id as EventId }),
      deps,
    );
    expect(check(fromA, 'Agent chain')).toEqual({
      k: 'Agent chain',
      ok: true,
      d: '1 of 2 agents in this chain',
    });
    const fromB = await publish(
      t.ctx,
      asAgent(t, b, { causationId: fromA.event.id as EventId }),
      deps,
    );
    expect(check(fromB, 'Agent chain')?.d).toBe('2 of 2 agents in this chain');

    const fromC = await publish(
      t.ctx,
      asAgent(t, c, { causationId: fromB.event.id as EventId }),
      deps,
    );
    expect(fromC.accepted).toBe(false);
    expect(fromC.event.reason).toBe(
      'Agent chain limit exceeded (3 of 2 agents): too many agents in one chain',
    );
    expect(check(fromC, 'Idempotency')).toEqual({ k: 'Idempotency', ok: null, d: 'Skipped' });

    // An agent already in the chain may act again; the blocked agent was not added.
    const againA = await publish(
      t.ctx,
      asAgent(t, a, { causationId: fromB.event.id as EventId }),
      deps,
    );
    expect(againA.accepted).toBe(true);
    expect(check(againA, 'Agent chain')?.d).toBe('2 of 2 agents in this chain');

    // People and flows never add an agent, and another correlation starts again.
    expect(
      check(
        await publish(t.ctx, human(t, { causationId: fromB.event.id as EventId }), deps),
        'Agent chain',
      ),
    ).toEqual({ k: 'Agent chain', ok: true, d: 'Not an agent source' });
    const elsewhere = await publish(
      t.ctx,
      asAgent(t, c, { correlationId: newId('cor') as CorrelationId }),
      deps,
    );
    expect(check(elsewhere, 'Agent chain')?.d).toBe('1 of 2 agents in this chain');
  });

  it('does not count agents of another tenant or workspace with the same correlation', async () => {
    const t = await makeTenant('chainiso');
    const other = await makeTenant('chainother');
    await setPolicy(t, { maxAgents: 1 });
    const [mine] = (await agentsWithContract(t, ['Concierge'])) as [AgentId];
    const [theirs] = (await agentsWithContract(other, ['Concierge'])) as [AgentId];
    const correlationId = newId('cor') as CorrelationId;
    expect(
      (await publish(other.ctx, asAgent(other, theirs, { correlationId }), deps)).accepted,
    ).toBe(true);
    const result = await publish(t.ctx, asAgent(t, mine, { correlationId }), deps);
    expect(check(result, 'Agent chain')?.d).toBe('1 of 1 agents in this chain');
  });

  it('keeps test and live events of one correlation apart (D-32)', async () => {
    const t = await makeTenant('chaintest');
    await setPolicy(t, { maxAgents: 1 });
    const [a, b] = (await agentsWithContract(t, ['Concierge', 'Maintenance'])) as [
      AgentId,
      AgentId,
    ];
    const correlationId = newId('cor') as CorrelationId;
    expect(
      (await publish(t.ctx, asAgent(t, a, { correlationId, test: true }), deps)).accepted,
    ).toBe(true);
    // A live event of another agent in the same correlation does not see the test agent.
    const live = await publish(t.ctx, asAgent(t, b, { correlationId }), deps);
    expect(check(live, 'Agent chain')?.d).toBe('1 of 1 agents in this chain');
    // Nor does a test event see the live agent: only its own test chain counts.
    const test = await publish(t.ctx, asAgent(t, a, { correlationId, test: true }), deps);
    expect(check(test, 'Agent chain')?.d).toBe('1 of 1 agents in this chain');
    const blocked = await publish(t.ctx, asAgent(t, b, { correlationId, test: true }), deps);
    expect(blocked.accepted).toBe(false);
  });
});

describe('Budget: spend today in the organisation time zone (FR-22 #4, D-120, D-123)', () => {
  async function spend(t: Tenant, agentId: AgentId, at: string, pence: number) {
    const trigger = await publish(t.ctx, human(t), deps);
    await withTenant(t.ctx, (tx) =>
      tx.insert(schema.agentTurns).values({
        id: newId('turn'),
        orgId: t.orgId,
        workspaceId: t.ws,
        agentId,
        eventId: trigger.event.id as EventId,
        correlationId: trigger.event.correlationId as CorrelationId,
        status: 'completed',
        action: 'answered',
        costMicroPence: pence * 1_000_000,
        createdAt: at,
      }),
    );
  }

  it('counts spend since local midnight, not UTC midnight', async () => {
    // New York is UTC-5 in December.
    const t = await makeTenant('budgettz', 'America/New_York');
    const [agent] = (await agentsWithContract(t, ['Concierge'])) as [AgentId];
    // 18:30 on 4 December in New York (23:30 UTC).
    await spend(t, agent, '2026-12-04T23:30:00.000Z', 4000);

    // 20:00 on 4 December in New York (01:00 UTC on 5 December): the spend is today's.
    clock.set('2026-12-05T01:00:00.000Z');
    const late = await publish(t.ctx, asAgent(t, agent), deps);
    expect(late.event.reason).toBe('Daily budget reached for Agent');
    expect(check(late, 'Budget')?.d).toBe('£40.00 of £40.00 daily budget used');

    // 00:30 on 5 December in New York: a new day.
    clock.set('2026-12-05T05:30:00.000Z');
    const nextDay = await publish(t.ctx, asAgent(t, agent), deps);
    expect(nextDay.accepted).toBe(true);
    expect(check(nextDay, 'Budget')?.d).toBe('£0.00 of £40.00 daily budget used');
  });

  it('adds up turns since local midnight and stops at the budget', async () => {
    // Auckland is UTC+13 in December: local midnight on 5 December is 11:00 UTC on 4 December.
    const t = await makeTenant('budgetakl', 'Pacific/Auckland');
    const [agent] = (await agentsWithContract(t, ['Concierge'])) as [AgentId];
    await spend(t, agent, '2026-12-04T10:59:00.000Z', 3000); // 23:59 on 4 December, yesterday
    await spend(t, agent, '2026-12-04T11:00:00.000Z', 1300); // 00:00 on 5 December
    await spend(t, agent, '2026-12-05T09:00:00.000Z', 2700); // 22:00 on 5 December

    clock.set('2026-12-05T10:00:00.000Z'); // 23:00 on 5 December in Auckland
    const result = await publish(t.ctx, asAgent(t, agent), deps);
    expect(result.event.reason).toBe('Daily budget reached for Agent');
    // Yesterday's £30 is not counted.
    expect(check(result, 'Budget')?.d).toBe('£40.00 of £40.00 daily budget used');
  });
});
