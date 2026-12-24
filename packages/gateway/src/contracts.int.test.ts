// Contract events through gateway.publish() against the real infra/postgres image (BUILD_PLAN
// T3.1, SPEC FR-22 #2 and #3, D-41, D-115): schema validation at the live and a pinned version,
// agent grants, API key scopes and allow-lists, deprecated contracts, the contract stored on the
// event, and isolation between tenants. Contract rows are inserted as the contracts service
// stores them (the gateway sits below @weir/core, D-45).

import {
  type AgentId,
  type ApiKeyId,
  type ContractId,
  closeDatabase,
  configureDatabase,
  newId,
  type OrgId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type ContractField, contractJsonSchema } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { contractSchemaHash } from './contracts/validator';
import { publish } from './publish';
import { insertDefaultPolicy } from './store';
import type { GatewayDeps, PublishInput } from './types';

const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const deps: GatewayDeps = { clock };
const NAME = 'guest.checkin.early_request';

const V1: ContractField[] = [
  { name: 'reservationId', type: 'string', required: true, description: '' },
  { name: 'guestName', type: 'string', required: true, description: '' },
  { name: 'requestedTime', type: 'string', required: true, description: '' },
];
const V2: ContractField[] = [
  ...V1.slice(0, 2),
  { name: 'requestedTime', type: 'string', required: true, description: '', format: 'time' },
  { name: 'conversationId', type: 'string', required: true, description: '' },
];

interface Tenant {
  orgId: OrgId;
  userId: UserId;
  ws: WorkspaceId;
  ctx: TenantCtx;
}

let pg: TestPostgres;

async function makeTenant(name: string): Promise<Tenant> {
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
      sql`insert into organisations (id, name, slug) values (${orgId}, ${name}, ${`${name}-${orgId}`})`,
    );
    await tx.execute(
      sql`insert into workspaces (id, org_id, name) values (${ws}, ${orgId}, 'Production')`,
    );
    await insertDefaultPolicy(tx, { orgId, workspaceId: ws });
  });
  return { orgId, userId, ws, ctx };
}

async function insertContract(
  t: Tenant,
  versions: ContractField[][],
  patch: { status?: 'active' | 'deprecated'; grantTo?: AgentId } = {},
): Promise<ContractId> {
  const id = newId('ctr');
  await withTenant(t.ctx, async (tx) => {
    await tx.insert(schema.contracts).values({
      id,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: NAME,
      currentVersion: versions.length,
      risk: 'medium',
      approvalPolicy: 'None',
      status: patch.status ?? 'active',
    });
    for (const [index, fields] of versions.entries()) {
      const jsonSchema = contractJsonSchema(NAME, fields);
      await tx.insert(schema.contractVersions).values({
        contractId: id,
        version: index + 1,
        orgId: t.orgId,
        workspaceId: t.ws,
        title: 'Request early check-in',
        fields,
        jsonSchema: jsonSchema as unknown as Record<string, unknown>,
        schemaHash: contractSchemaHash(jsonSchema),
        note: index === 0 ? 'First version' : 'Added conversationId',
      });
    }
    if (patch.grantTo) {
      // The grantee is a real agent of the workspace (agent_contracts_agent_fk, T3.5, D-120).
      await tx.insert(schema.agents).values({
        id: patch.grantTo,
        orgId: t.orgId,
        workspaceId: t.ws,
        name: 'Guest Experience',
        purpose: 'Front line for guest conversations.',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        systemPrompt: 'You are Guest Experience.',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 4000,
      });
      await tx.insert(schema.agentContracts).values({
        agentId: patch.grantTo,
        contractId: id,
        orgId: t.orgId,
        workspaceId: t.ws,
      });
    }
  });
  return id;
}

async function insertKey(
  t: Tenant,
  scopes: string[],
  contractNames: string[] | null = null,
): Promise<ApiKeyId> {
  const id = newId('key');
  const prefix = `cdt_${id.slice(-8)}`;
  await withTenant(t.ctx, (tx) =>
    tx.insert(schema.apiKeys).values({
      id,
      orgId: t.orgId,
      workspaceId: t.ws,
      name: 'Integration',
      prefix,
      secretHash: 'c'.repeat(64),
      scopes,
      contractNames,
    }),
  );
  return id;
}

const valid = {
  reservationId: 'AA-24811',
  guestName: 'Zoë Ünal',
  requestedTime: '11:00',
  conversationId: 'conv_1',
};

function asAgent(t: Tenant, agentId: AgentId, patch: Partial<PublishInput> = {}): PublishInput {
  return {
    workspaceId: t.ws,
    name: NAME,
    data: valid,
    source: { kind: 'agent', id: agentId, label: 'Guest Experience' },
    principal: { kind: 'internal', service: 'agent', id: agentId, workspaceId: t.ws },
    // D-06: agent calls are keyed by their trigger event; a fresh one per call here.
    idempotencyBasis: { kind: 'agent', triggerEventId: newId('evt'), contractName: NAME },
    ...patch,
  };
}

function asKey(t: Tenant, keyId: ApiKeyId, patch: Partial<PublishInput> = {}): PublishInput {
  return {
    workspaceId: t.ws,
    name: NAME,
    data: valid,
    source: { kind: 'api', id: keyId, label: 'API key cdt_test' },
    principal: { kind: 'api_key', keyId, workspaceId: t.ws, via: 'api' },
    ...patch,
  };
}

const check = (result: { checks: { k: string; ok: boolean | null; d: string }[] }, k: string) =>
  result.checks.find((c) => c.k === k);

describe('contract events through the gateway (T3.1)', () => {
  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('accepts a granted agent and stores the contract and version on the event', async () => {
    const t = await makeTenant('granted');
    const agent = newId('ag');
    const contractId = await insertContract(t, [V1, V2], { grantTo: agent });
    const result = await publish(t.ctx, asAgent(t, agent), deps);
    expect(result.accepted).toBe(true);
    expect(check(result, 'Schema')).toEqual({
      k: 'Schema',
      ok: true,
      d: `Valid against ${NAME} v2`,
    });
    expect(check(result, 'Permission')).toEqual({
      k: 'Permission',
      ok: true,
      d: `Guest Experience is granted ${NAME}`,
    });
    expect(result.event).toMatchObject({ contractId, contractVersion: 2 });
    const [stored] = await withTenant(t.ctx, (tx) =>
      tx
        .select()
        .from(schema.events)
        .where(eq(schema.events.id, result.event.id as never)),
    );
    expect(stored).toMatchObject({ contractId, contractVersion: 2, status: 'accepted' });
  });

  it('blocks an agent that is not granted the contract, and records it', async () => {
    const t = await makeTenant('ungranted');
    const granted = newId('ag');
    const other = newId('ag');
    const contractId = await insertContract(t, [V1, V2], { grantTo: granted });
    const result = await publish(t.ctx, asAgent(t, other), deps);
    expect(result.accepted).toBe(false);
    expect(result.event.reason).toBe(`Permission denied: Guest Experience is not granted ${NAME}`);
    expect(result.event).toMatchObject({ status: 'blocked', contractId, contractVersion: 2 });
    expect(result.checks.slice(3).every((c) => c.ok === null)).toBe(true);
    const ledger = await withTenant(t.ctx, (tx) =>
      tx
        .select({ type: schema.ledgerEntries.type, summary: schema.ledgerEntries.summary })
        .from(schema.ledgerEntries)
        .where(eq(schema.ledgerEntries.workspaceId, t.ws)),
    );
    expect(ledger).toContainEqual({
      type: 'event.blocked',
      summary: `${NAME} blocked: Permission denied: Guest Experience is not granted ${NAME}`,
    });
    expect(result.routed).toEqual({ runIds: [], turnIds: [], resumedRunIds: [] });
  });

  it('refuses agent events that are not contracts', async () => {
    const t = await makeTenant('agentnoncontract');
    const agent = newId('ag');
    const result = await publish(t.ctx, asAgent(t, agent, { name: 'guest.reply.sent' }), deps);
    expect(result.event.reason).toBe('Agent tried to publish an event that is not a contract');
    expect(result.event.contractId).toBeNull();
  });

  it('validates against the live version and keeps pinned earlier versions valid', async () => {
    const t = await makeTenant('pinned');
    const agent = newId('ag');
    await insertContract(t, [V1, V2], { grantTo: agent });
    const v1Data = { reservationId: 'AA-1', guestName: 'Sam', requestedTime: 'around noon' };

    const live = await publish(t.ctx, asAgent(t, agent, { data: v1Data }), deps);
    expect(live.accepted).toBe(false);
    expect(check(live, 'Schema')).toEqual({
      k: 'Schema',
      ok: false,
      d: 'requestedTime must be HH:MM; conversationId is required',
    });
    expect(live.event.reason).toBe('Schema validation failed: requestedTime must be HH:MM');
    // Ledger and event never hold the rejected value in the reason.
    expect(live.event.reason).not.toContain('around noon');

    const pinned = await publish(
      t.ctx,
      asAgent(t, agent, { data: v1Data, contractVersion: 1 }),
      deps,
    );
    expect(pinned.accepted).toBe(true);
    expect(check(pinned, 'Schema')?.d).toBe(`Valid against ${NAME} v1`);
    expect(pinned.event.contractVersion).toBe(1);

    const missing = await publish(t.ctx, asAgent(t, agent, { contractVersion: 7 }), deps);
    expect(missing.event.reason).toBe(`Schema validation failed: ${NAME} has no version 7`);
    expect(missing.event.contractVersion).toBeNull();

    const extra = await publish(
      t.ctx,
      asAgent(t, agent, { data: { ...valid, roomNumber: '12' } }),
      deps,
    );
    expect(extra.event.reason).toBe(
      'Schema validation failed: roomNumber is not a field of this contract',
    );
  });

  it('refuses a deprecated contract even for a granted agent and a person', async () => {
    const t = await makeTenant('deprecated');
    const agent = newId('ag');
    await insertContract(t, [V1, V2], { grantTo: agent, status: 'deprecated' });
    const byAgent = await publish(t.ctx, asAgent(t, agent), deps);
    expect(check(byAgent, 'Schema')?.d).toBe('Not checked: the contract is deprecated');
    expect(byAgent.event.reason).toBe(`Permission denied: ${NAME} is deprecated`);
    const byPerson = await publish(
      t.ctx,
      {
        workspaceId: t.ws,
        name: NAME,
        data: valid,
        source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
        principal: { kind: 'session', userId: t.userId },
      },
      deps,
    );
    expect(byPerson.event.reason).toBe(`Permission denied: ${NAME} is deprecated`);
  });

  it('applies API key scopes and contract lists (D-41)', async () => {
    const t = await makeTenant('keys');
    await insertContract(t, [V1, V2]);
    const all = await insertKey(t, ['contracts:call']);
    const writeOnly = await insertKey(t, ['events:write']);
    const listed = await insertKey(t, ['contracts:call'], [NAME]);
    const other = await insertKey(
      t,
      ['contracts:call', 'events:write'],
      ['billing.refund.request'],
    );

    expect((await publish(t.ctx, asKey(t, all), deps)).accepted).toBe(true);
    expect((await publish(t.ctx, asKey(t, listed), deps)).accepted).toBe(true);
    expect((await publish(t.ctx, asKey(t, writeOnly), deps)).event.reason).toBe(
      'Permission denied: API key lacks the contracts:call scope',
    );
    expect((await publish(t.ctx, asKey(t, other), deps)).event.reason).toBe(
      `Permission denied: This API key may not call ${NAME}`,
    );
    // Plain events need events:write.
    const plain = await publish(t.ctx, asKey(t, all, { name: 'pms.booking.created' }), deps);
    expect(plain.event.reason).toBe('Permission denied: API key lacks the events:write scope');
    const plainOk = await publish(
      t.ctx,
      asKey(t, writeOnly, { name: 'pms.booking.created' }),
      deps,
    );
    expect(check(plainOk, 'Permission')?.d).toBe('API key with events:write');
  });

  it('refuses a key revoked after the edge authenticated it', async () => {
    const t = await makeTenant('revoked');
    await insertContract(t, [V1, V2]);
    const keyId = await insertKey(t, ['contracts:call']);
    await withTenant(t.ctx, (tx) =>
      tx
        .update(schema.apiKeys)
        .set({ status: 'revoked', revokedAt: clock.now().toISOString() })
        .where(eq(schema.apiKeys.id, keyId)),
    );
    expect((await publish(t.ctx, asKey(t, keyId), deps)).event.reason).toBe(
      'Permission denied: The API key is no longer active',
    );
  });

  it('never sees another tenant’s contract or grant', async () => {
    const a = await makeTenant('tenanta');
    const b = await makeTenant('tenantb');
    const agent = newId('ag');
    await insertContract(a, [V1, V2], { grantTo: agent });
    // Tenant b has no contract with this name: the event is not a contract there, so an agent
    // with the same ID is refused for publishing a non-contract event.
    const result = await publish(b.ctx, asAgent(b, agent), deps);
    expect(result.event.contractId).toBeNull();
    expect(result.event.reason).toBe('Agent tried to publish an event that is not a contract');
    // And b's own contract with that name does not inherit a's grant.
    await insertContract(b, [V1]);
    const { conversationId: _unused, ...v1Data } = valid;
    const again = await publish(b.ctx, asAgent(b, agent, { data: v1Data }), deps);
    expect(again.event.reason).toBe(`Permission denied: Guest Experience is not granted ${NAME}`);
  });
});
