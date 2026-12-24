// Ask Jev (D-309) end to end against the real infra/postgres image: setting Jev up creates the
// built-in `jev.ask` contract; an LLM agent granted it calls it as a tool, the call is published
// through the gateway as the agent, a fake Jev answers with the organisation's key and model, and
// the model reads the answers in the same turn. Jev's tokens and cost add to the turn (and so to
// the agent's spend). An agent without the grant cannot ask.

import { randomBytes } from 'node:crypto';
import {
  type AgentActor,
  type ContractActor,
  grantContractToAgent,
  seedSampleAgents,
  seedSampleContracts,
  setUpDecisionEngine,
  signUpOwner,
} from '@weir/core';
import {
  type AgentId,
  type AgentTurnId,
  agentTurns,
  closeDatabase,
  configureDatabase,
  contracts,
  orgDataKeyStore,
  runMigrations,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import type { JevAskInput, JevClient } from '@weir/providers';
import {
  type AgentTurnJob,
  JEV_ASK_CONTRACT_NAME,
  QUEUE_NAMES,
  readTurnToolCalls,
  signUpSchema,
} from '@weir/schemas';
import {
  createFakeClock,
  scriptedProviders,
  startPostgres,
  type TestPostgres,
  textReply,
  toolCallReply,
} from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AgentTurnDeps, runAgentTurn } from './agent';
import { storedJevKeys } from './jev';
import { FakeQueue } from './test/harness';

const clock = createFakeClock('2026-12-09T10:00:00.000Z');
const signal = new AbortController().signal;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const KEY = 'tsk_live_ask_jev_9f3a';

let pg: TestPostgres;
let tenant: TenantCtx;
let actor: AgentActor & ContractActor;
let ws: WorkspaceId;
let guestAgent: AgentId;
let queue: FakeQueue;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: 'owner@ask-jev.example',
      password: 'correct horse battery staple',
      organisationName: 'Arvel Ask Jev',
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  ws = created.workspaceId;
  tenant = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  };
  actor = { tenant, role: 'owner' } as AgentActor & ContractActor;
  const seededContracts = await seedSampleContracts(actor, ws, 'arvel');
  const seeded = await seedSampleAgents(actor, ws, 'arvel', seededContracts);
  const guest = seeded.find((a) => a.key === 'guest');
  if (!guest) throw new Error('Guest Experience was not seeded');
  guestAgent = guest.agentId as AgentId;
  queue = new FakeQueue(clock);
  await setUpDecisionEngine(
    actor,
    { engine: 'jev', apiKey: KEY, model: 'jev-preview' },
    { vault, jev: { listModels: async () => [] } },
  );
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

function fakeJev() {
  const calls: JevAskInput[] = [];
  const client: JevClient = {
    listModels: async () => [],
    async ask(input) {
      calls.push(input);
      return {
        model: 'jev-1.15.0-preview',
        answers: { is_complaint: { type: 'noul', noul: 0.91, confidence: 0.91 } },
        usage: { model: 'jev-1.15.0-preview', tokensIn: 500, tokensOut: 3, costMicroPence: 1680 },
      };
    },
  };
  return { calls, client };
}

const turnDeps = (
  providers: ReturnType<typeof scriptedProviders>,
  jev: ReturnType<typeof fakeJev>,
): AgentTurnDeps => ({
  keys: {
    resolve: async (_orgId, provider) => ({
      provider,
      apiKey: `test-key-${provider}`,
      routing: 'eu',
      endpoint: null,
    }),
  },
  adapters: (provider) => providers.adapters[provider],
  fakeProviders: false,
  queue,
  clock,
  // The real stored key, opened with the vault: proves the key round trip.
  jev: { client: jev.client, keys: storedJevKeys(vault) },
});

async function guestTurn(conversationId: string, message: string): Promise<AgentTurnJob> {
  clock.advance(60_000);
  const published = await publish(
    tenant,
    {
      workspaceId: ws as never,
      name: 'guest.message.received',
      data: { conversationId, channel: 'webchat', guestName: 'Amelia Hart', message },
      source: { kind: 'human', id: tenant.userId as string, label: 'Morgan West' },
      principal: { kind: 'session', userId: tenant.userId as never },
    },
    { clock, router: createFlowRouter({ queue }) },
  );
  const job = queue.jobs
    .filter((j) => j.queue === QUEUE_NAMES.agentTurn)
    .map((j) => j.data as AgentTurnJob)
    .find((d) => d.eventId === published.event.id && d.agentId === guestAgent);
  if (!job) throw new Error('no agent.turn job');
  return job;
}

const turnRow = async (turnId: string) => {
  const [row] = await withTenant(tenant, (tx) =>
    tx
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.id, turnId as AgentTurnId)),
  );
  if (!row) throw new Error('no turn');
  return row;
};

const askArgs = {
  state: '{"message":"The room was cold all night"}',
  questions: { is_complaint: { type: 'noul', instructions: 'Is the guest complaining?' } },
};

describe('Ask Jev (D-309)', () => {
  it('is not answered for an agent without the grant', async () => {
    const jev = fakeJev();
    const providers = scriptedProviders([
      toolCallReply(JEV_ASK_CONTRACT_NAME, askArgs),
      textReply('Sorry about that.'),
    ]);
    const job = await guestTurn('conv-ask-jev-1', 'The room was cold all night');
    await runAgentTurn(job, turnDeps(providers, jev), { lastAttempt: false, signal });
    expect(jev.calls).toHaveLength(0);
  });

  it('answers a granted agent in the turn, with the stored key and model, adding the cost', async () => {
    const [askContract] = await withTenant(tenant, (tx) =>
      tx
        .select({ id: contracts.id, status: contracts.status })
        .from(contracts)
        .where(
          and(eq(contracts.workspaceId, ws as never), eq(contracts.name, JEV_ASK_CONTRACT_NAME)),
        ),
    );
    expect(askContract?.status).toBe('active');
    if (!askContract) throw new Error('no jev.ask contract');
    await grantContractToAgent(actor, ws as never, askContract.id, guestAgent);

    const jev = fakeJev();
    const seen: string[] = [];
    const providers = scriptedProviders([
      toolCallReply(JEV_ASK_CONTRACT_NAME, askArgs, { text: 'Let me check.' }),
      (request) => {
        seen.push(JSON.stringify(request));
        return textReply("I'm sorry the room was cold. I've told the team.");
      },
    ]);
    const job = await guestTurn('conv-ask-jev-2', 'The room was cold all night');
    const outcome = await runAgentTurn(job, turnDeps(providers, jev), {
      lastAttempt: false,
      signal,
    });
    expect(outcome).toEqual({ kind: 'completed', action: 'called_contract', delivered: true });
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]).toMatchObject({
      apiKey: KEY,
      model: 'jev-preview',
      state: { message: 'The room was cold all night' },
      questions: { is_complaint: { type: 'noul', instructions: 'Is the guest complaining?' } },
      idempotencyKey: `turn:${job.turnId}:${JEV_ASK_CONTRACT_NAME}`,
    });
    // The model read the answers in the same turn.
    expect(seen[0]).toContain('is_complaint');
    expect(seen[0]).toContain('0.91');
    const turn = await turnRow(job.turnId);
    expect(readTurnToolCalls(turn.toolCalls).map((c) => [c.contract, c.kind, c.outcome])).toEqual([
      [JEV_ASK_CONTRACT_NAME, 'jev', 'ok'],
    ]);
    // Jev's tokens add to the model's (the fake adapter's default usage) and so does its cost.
    expect(turn.tokensIn).toBeGreaterThanOrEqual(500);
    expect(turn.costMicroPence).toBeGreaterThanOrEqual(1680);
    // The key never lands on the turn.
    expect(JSON.stringify(turn)).not.toContain(KEY);
  });
});
