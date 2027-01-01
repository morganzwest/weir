// A Jev's turns end to end (D-256, D-258, D-259, D-309) against the real infra/postgres image: a
// guest message published through the gateway queues a turn for the subscribed Jev; the worker
// checks its rules' free conditions, asks a fake Jev once for the questions the first match may
// still need, and either replies with the rendered template, publishes the granted contract as
// the agent (hop + 1, same correlation, caused by the message), or does nothing. Turns decided by
// free checks cost nothing; turns that asked Jev record its answers, model, tokens and cost. The
// ledger names no guest. Without a Jev key, turns skip.

import { randomBytes } from 'node:crypto';
import {
  type AgentActor,
  addHandoffContract,
  type ContractActor,
  createJev,
  getJev,
  pauseJev,
  seedSampleContracts,
  setUpDecisionEngine,
  signUpOwner,
  turnOffDecisionEngine,
  updateJev,
} from '@weir/core';
import {
  type AgentId,
  type AgentTurnId,
  agents,
  agentTurns,
  closeDatabase,
  configureDatabase,
  conversationHandoffs,
  conversationMessages,
  decisionEngines,
  type EventId,
  orgDataKeyStore,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, type PublishInput, publish } from '@weir/gateway';
import { type JevAskInput, type JevClient, JevError } from '@weir/providers';
import {
  AGENT_TURN_COPY,
  type AgentTurnJob,
  HANDOFF_CONTRACT_NAME,
  HANDOFF_COPY,
  JEV_COPY,
  JEV_LIMITS,
  type JevAnswer,
  QUEUE_NAMES,
  readJevMatch,
  signUpSchema,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AgentTurnDeps, runAgentTurn } from './agent';
import { FakeQueue } from './test/harness';

const { events, ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const signal = new AbortController().signal;
const GUEST = 'Amelia Hart';
const CONVERSATION = 'conv-jev';
let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});
afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

interface World {
  tenant: TenantCtx;
  actor: AgentActor;
  ws: string;
  jevId: string;
  queue: FakeQueue;
}

let counter = 0;
async function world(): Promise<World> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@jev-turns.example`,
      password: 'correct horse battery staple',
      organisationName: `Jev turns ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  };
  const actor = { tenant, role: 'owner' } as AgentActor & ContractActor;
  // D-307, D-309: a Jev needs the Jev engine set up in Model providers, with an API key.
  await setUpDecisionEngine(
    actor,
    { engine: 'jev', apiKey: 'tsk_test_0123456789' },
    { vault, jev: { listModels: async () => [] } },
  );
  const contracts = await seedSampleContracts(actor, created.workspaceId, 'arvel');
  const issue = contracts.find((c) => c.key === 'issue');
  if (!issue) throw new Error('guest.issue.report was not seeded');
  const jev = await createJev(actor, created.workspaceId, {
    name: 'Front desk rules',
    subscribes: ['guest.message.received'],
    contractIds: [issue.contractId],
    rules: {
      rules: [
        {
          id: 'fault',
          name: 'Heating fault',
          match: 'all',
          conditions: [{ field: 'message', op: 'contains', value: 'heating', ignoreCase: true }],
          action: {
            kind: 'contract',
            contract: 'guest.issue.report',
            fields: {
              reservationId: '{{ event.data.reservationId }}',
              guestName: '{{ event.data.guestName }}',
              unit: '{{ event.data.unit }}',
              category: 'heating',
              description: '{{ event.data.message }}',
              conversationId: '{{ event.data.conversationId }}',
            },
          },
        },
        {
          id: 'wifi',
          name: 'Wi-fi',
          match: 'any',
          conditions: [{ field: 'message', op: 'matches', value: 'wi-?fi', ignoreCase: true }],
          action: {
            kind: 'reply',
            text: 'The wi-fi code is on the card in {{ event.data.unit }}.',
          },
        },
      ],
      otherwise: { kind: 'nothing' },
    },
  });
  return { tenant, actor, ws: created.workspaceId, jevId: jev.id, queue: new FakeQueue(clock) };
}

/** A fake Jev: answers from `answers` (or throws it), recording every request. */
function fakeJev(answers: Record<string, JevAnswer> | Error = {}) {
  const calls: JevAskInput[] = [];
  const client: JevClient = {
    listModels: async () => [],
    async ask(input) {
      calls.push(input);
      if (answers instanceof Error) throw answers;
      return {
        model: 'jev-1.14.0',
        answers,
        usage: { model: 'jev-1.14.0', tokensIn: 2000, tokensOut: 6, costMicroPence: 6720 },
      };
    },
  };
  return { calls, client };
}

const deps = (w: World, jev = fakeJev()): AgentTurnDeps => ({
  keys: { resolve: async () => null },
  adapters: () => {
    throw new Error('A Jev never calls a chat model.');
  },
  fakeProviders: false,
  queue: w.queue,
  clock,
  jev: {
    client: jev.client,
    keys: { resolve: async () => ({ apiKey: 'tsk_test_0123456789', model: 'jev-latest' }) },
  },
});

async function guestMessage(w: World, message: string) {
  clock.advance(60_000);
  const input: PublishInput = {
    workspaceId: w.ws as never,
    name: 'guest.message.received',
    data: {
      conversationId: CONVERSATION,
      channel: 'webchat',
      guestName: GUEST,
      reservationId: 'AA-24811',
      unit: 'Shoreditch 4.12',
      message,
    },
    source: { kind: 'human', id: w.tenant.userId as string, label: 'Morgan West' },
    principal: { kind: 'session', userId: w.tenant.userId as never },
  };
  const result = await publish(w.tenant, input, {
    clock,
    router: createFlowRouter({ queue: w.queue }),
  });
  expect(result.accepted).toBe(true);
  const job = w.queue.jobs
    .filter((j) => j.queue === QUEUE_NAMES.agentTurn)
    .map((j) => j.data as AgentTurnJob)
    .find((d) => d.eventId === result.event.id && d.agentId === w.jevId);
  if (!job) throw new Error('no agent.turn job for the Jev');
  return { eventId: result.event.id as EventId, correlationId: result.event.correlationId, job };
}

const turnOf = async (w: World, turnId: string) => {
  const [row] = await withTenant(w.tenant, (tx) =>
    tx
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.id, turnId as AgentTurnId)),
  );
  if (!row) throw new Error('turn not found');
  return row;
};

const ledgerOfTurn = async (w: World, turnId: string) => {
  const rows = await withTenant(w.tenant, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, w.ws as never))
      .orderBy(asc(ledgerEntries.seq)),
  );
  return rows.filter((r) => (r.payload as { turnId?: string }).turnId === turnId);
};

const repliesOf = (w: World, turnId: string) =>
  withTenant(w.tenant, (tx) =>
    tx
      .select()
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.conversationId, CONVERSATION),
          eq(conversationMessages.turnId, turnId as AgentTurnId),
        ),
      ),
  );

const run = (job: AgentTurnJob, d: AgentTurnDeps) =>
  runAgentTurn(job, d, { lastAttempt: false, signal });

const urgentRule = {
  id: 'urgent',
  name: 'Urgent issue',
  match: 'all' as const,
  conditions: [{ field: 'message', op: 'exists' as const }],
  questions: [
    {
      name: 'is_urgent',
      question: { type: 'noul' as const, instructions: 'Is this urgent? {{ event.data.unit }}' },
      test: { kind: 'noul' as const, answer: 'yes' as const, atLeast: 0.7 },
    },
  ],
  action: { kind: 'reply' as const, text: 'Someone is on the way to {{ event.data.unit }}.' },
};

async function withQuestions(w: World) {
  const current = await getJev(w.actor, w.ws as never, w.jevId);
  await updateJev(w.actor, w.ws as never, w.jevId, {
    expectedUpdatedAt: current.updatedAt,
    name: current.name,
    purpose: current.purpose,
    rules: { ...current.rules, rules: [...current.rules.rules, urgentRule] },
  });
}

describe('Jev questions (D-309)', () => {
  it('does not ask Jev when a free check decides first', async () => {
    const w = await world();
    await withQuestions(w);
    const jev = fakeJev({ is_urgent: { type: 'noul', noul: 0.9, confidence: 0.9 } });
    const { job } = await guestMessage(w, 'What is the WiFi password?');
    expect(await run(job, deps(w, jev))).toMatchObject({ action: 'answered' });
    expect(jev.calls).toHaveLength(0);
    expect(await turnOf(w, job.turnId)).toMatchObject({
      provider: null,
      tokensIn: 0,
      costMicroPence: 0,
      jevMatch: { ruleId: 'wifi' },
    });
  });

  it('asks Jev once, decides on the threshold and records answers, model, tokens and cost', async () => {
    const w = await world();
    await withQuestions(w);
    const jev = fakeJev({ is_urgent: { type: 'noul', noul: 0.82, confidence: 0.82 } });
    const { job } = await guestMessage(w, 'Water is coming through the ceiling');
    expect(await run(job, deps(w, jev))).toMatchObject({ action: 'answered' });
    expect(jev.calls).toHaveLength(1);
    expect(jev.calls[0]).toMatchObject({
      model: 'jev-latest',
      questions: {
        is_urgent: { type: 'noul', instructions: 'Is this urgent? Shoreditch 4.12' },
      },
      idempotencyKey: `turn:${job.turnId}:jev`,
    });
    // The state is the event's data.
    expect(jev.calls[0]?.state).toMatchObject({ message: 'Water is coming through the ceiling' });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      action: 'answered',
      reply: 'Someone is on the way to Shoreditch 4.12.',
      provider: 'jev',
      model: 'jev-1.14.0',
      tokensIn: 2000,
      tokensOut: 6,
      costMicroPence: 6720,
      jevMatch: {
        ruleId: 'urgent',
        position: 3,
        jev: {
          model: 'jev-1.14.0',
          answers: { is_urgent: { type: 'noul', noul: 0.82, confidence: 0.82 } },
        },
      },
    });
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(JSON.stringify(ledger)).not.toContain('ceiling');
    expect(JSON.stringify(ledger)).not.toContain(GUEST);

    // Below the threshold the rule fails, and the otherwise rule (nothing) decides.
    const low = fakeJev({ is_urgent: { type: 'noul', noul: 0.6, confidence: 0.6 } });
    const next = await guestMessage(w, 'The kettle is slow');
    expect(await run(next.job, deps(w, low))).toMatchObject({ action: 'skipped' });
    expect(await turnOf(w, next.job.turnId)).toMatchObject({
      provider: 'jev',
      costMicroPence: 6720,
      jevMatch: { otherwise: true },
    });
  });

  it('retries a Jev outage, then fails the turn with the reason on the last attempt', async () => {
    const w = await world();
    await withQuestions(w);
    const jev = fakeJev(new JevError('unavailable', { status: 503 }));
    const { job } = await guestMessage(w, 'Water is coming through the ceiling');
    await expect(run(job, deps(w, jev))).rejects.toBeInstanceOf(JevError);
    expect(await runAgentTurn(job, deps(w, jev), { lastAttempt: true, signal })).toMatchObject({
      action: 'failed',
    });
    expect(await turnOf(w, job.turnId)).toMatchObject({
      action: 'failed',
      reason: 'Jev is unavailable right now. Try again in a moment.',
    });
  });

  it('skips every turn while Jev has no API key', async () => {
    const w = await world();
    // The 0059 backfill shape: the row without a key.
    await withTenant(w.tenant, async (tx) => {
      await tx.delete(decisionEngines).where(eq(decisionEngines.orgId, w.tenant.orgId));
      await tx.insert(decisionEngines).values({ orgId: w.tenant.orgId, engine: 'jev' });
    });
    const jev = fakeJev();
    const { job } = await guestMessage(w, 'What is the WiFi password?');
    expect(await run(job, deps(w, jev))).toMatchObject({ action: 'skipped' });
    expect(jev.calls).toHaveLength(0);
    expect(await turnOf(w, job.turnId)).toMatchObject({
      reason: AGENT_TURN_COPY.reasons.engineNeedsKey,
    });
    expect((await ledgerOfTurn(w, job.turnId)).map((l) => l.summary)).toEqual([
      'Front desk rules skipped a turn: engine has no API key',
    ]);
  });
});

describe('Jev turns (D-256)', () => {
  it('replies with the rendered template of the first rule that matches, at no cost', async () => {
    const w = await world();
    const { job } = await guestMessage(w, 'What is the WiFi password?');
    expect(await run(job, deps(w))).toEqual({
      kind: 'completed',
      action: 'answered',
      delivered: true,
    });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      status: 'completed',
      action: 'answered',
      intent: 'reply',
      reply: 'The wi-fi code is on the card in Shoreditch 4.12.',
      provider: null,
      model: null,
      tokensIn: 0,
      tokensOut: 0,
      costMicroPence: 0,
      jevMatch: { ruleId: 'wifi', position: 2, name: 'Wi-fi', otherwise: false, action: 'reply' },
      // D-261: the Jev's version 1, made when it was created.
      agentVersion: 1,
    });
    const replies = await repliesOf(w, job.turnId);
    expect(replies.map((r) => r.body)).toEqual([
      'The wi-fi code is on the card in Shoreditch 4.12.',
    ]);
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(ledger.map((l) => [l.type, l.summary])).toEqual([
      ['agent.turn', 'Front desk rules replied by rule 2'],
    ]);
    expect(ledger[0]?.payload).toMatchObject({
      kind: 'jev',
      rule: { ruleId: 'wifi', position: 2 },
      costMicroPence: 0,
      agentVersion: 1,
    });
    expect(JSON.stringify(ledger)).not.toContain('Amelia');
  });

  it('publishes the granted contract as the agent, with fields from the event, and no reply', async () => {
    const w = await world();
    const { eventId, correlationId, job } = await guestMessage(w, 'The heating is not working');
    expect(await run(job, deps(w))).toEqual({
      kind: 'completed',
      action: 'called_contract',
      delivered: false,
    });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      action: 'called_contract',
      intent: 'contract',
      contractName: 'guest.issue.report',
      reply: null,
      costMicroPence: 0,
      jevMatch: { ruleId: 'fault', position: 1 },
    });
    const [call] = await withTenant(w.tenant, (tx) =>
      tx
        .select()
        .from(events)
        .where(eq(events.id, turn.callEventId as EventId)),
    );
    expect(call).toMatchObject({
      name: 'guest.issue.report',
      status: 'accepted',
      hop: 1,
      correlationId,
      causationId: eventId,
      source: { kind: 'agent', id: w.jevId, label: 'Front desk rules' },
      meta: { viaTurn: job.turnId, conversationId: CONVERSATION },
      data: {
        reservationId: 'AA-24811',
        guestName: GUEST,
        unit: 'Shoreditch 4.12',
        category: 'heating',
        description: 'The heating is not working',
        conversationId: CONVERSATION,
      },
    });
    const budget = ((call?.checks ?? []) as { k: string; ok: boolean; d: string }[]).find(
      (c) => c.k === 'Budget',
    );
    expect(budget).toEqual({ k: 'Budget', ok: true, d: 'Decision agent, no daily budget' });
    expect(await repliesOf(w, job.turnId)).toEqual([]);
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(ledger.map((l) => l.summary)).toEqual([
      'Front desk rules called guest.issue.report by rule 1',
    ]);
  });

  it('hands the conversation off by a rule, and replies with the fixed line (D-275)', async () => {
    const w = await world();
    const settings = await addHandoffContract(w.actor, w.ws as WorkspaceId);
    if (!settings.contractId) throw new Error('the hand-off contract was not added');
    const jev = await createJev(w.actor, w.ws as WorkspaceId, {
      name: 'Person rules',
      subscribes: ['guest.message.received'],
      contractIds: [settings.contractId],
      rules: {
        rules: [
          {
            id: 'person',
            name: 'Asks for a person',
            match: 'any',
            conditions: [{ field: 'message', op: 'contains', value: 'person', ignoreCase: true }],
            action: {
              kind: 'contract',
              contract: HANDOFF_CONTRACT_NAME,
              fields: {
                reason: 'The guest asked for a person.',
                summary: '{{ event.data.message }}',
              },
            },
          },
        ],
        otherwise: { kind: 'nothing' },
      },
    });
    const v = { ...w, jevId: jev.id };
    const { job } = await guestMessage(v, 'Can I talk to a person please?');
    expect(await run(job, deps(v))).toMatchObject({ kind: 'completed', action: 'called_contract' });
    expect(await turnOf(v, job.turnId)).toMatchObject({
      action: 'called_contract',
      contractName: HANDOFF_CONTRACT_NAME,
      reply: HANDOFF_COPY.guestLine,
    });
    const handoffs = await withTenant(w.tenant, (tx) =>
      tx
        .select({ status: conversationHandoffs.status, reason: conversationHandoffs.reason })
        .from(conversationHandoffs)
        .where(eq(conversationHandoffs.conversationId, CONVERSATION)),
    );
    expect(handoffs).toEqual([{ status: 'open', reason: 'The guest asked for a person.' }]);
  });

  it('does nothing by the otherwise rule, and skips while paused', async () => {
    const w = await world();
    const { job } = await guestMessage(w, 'Thanks, all good');
    expect(await run(job, deps(w))).toEqual({
      kind: 'completed',
      action: 'skipped',
      delivered: false,
    });
    expect(await turnOf(w, job.turnId)).toMatchObject({
      action: 'skipped',
      reason: JEV_COPY.didNothing(null),
      jevMatch: { otherwise: true, action: 'nothing' },
    });
    expect((await ledgerOfTurn(w, job.turnId)).map((l) => l.summary)).toEqual([
      'Front desk rules did nothing by its otherwise rule',
    ]);

    const second = await guestMessage(w, 'Wifi again');
    await pauseJev(w.actor, w.ws as never, w.jevId);
    expect(await run(second.job, deps(w))).toMatchObject({ action: 'skipped' });
    expect(await turnOf(w, second.job.turnId)).toMatchObject({
      reason: AGENT_TURN_COPY.reasons.paused,
      jevMatch: null,
    });
  });

  it('skips a Jev whose engine is turned off, even if it is somehow still active (D-307)', async () => {
    const w = await world();
    const { job } = await guestMessage(w, 'What is the wifi code?');
    const off = await turnOffDecisionEngine(w.actor, 'jev');
    expect(off.agentsPaused.map((a) => a.id)).toEqual([w.jevId]);
    // As if a concurrent activation won the race against turning Jev off.
    await withTenant(w.tenant, (tx) =>
      tx
        .update(agents)
        .set({ status: 'active' })
        .where(eq(agents.id, w.jevId as AgentId)),
    );
    expect(await run(job, deps(w))).toMatchObject({ action: 'skipped' });
    expect(await turnOf(w, job.turnId)).toMatchObject({
      reason: AGENT_TURN_COPY.reasons.engineOff,
      jevMatch: null,
    });
    expect((await ledgerOfTurn(w, job.turnId)).map((l) => l.summary)).toEqual([
      'Front desk rules skipped a turn: engine switched off',
    ]);
    expect(await repliesOf(w, job.turnId)).toEqual([]);
  });

  it('keeps the rule on record when a missing template path is long (D-259)', async () => {
    const w = await world();
    const current = await getJev(w.actor, w.ws as never, w.jevId);
    // A valid template path (up to 500 characters) longer than one stored warning.
    const field = `x${'y'.repeat(320)}`;
    await updateJev(w.actor, w.ws as never, w.jevId, {
      expectedUpdatedAt: current.updatedAt,
      name: current.name,
      purpose: current.purpose,
      rules: {
        ...current.rules,
        rules: [
          {
            id: 'parking',
            name: 'Parking',
            match: 'all',
            conditions: [{ field: 'message', op: 'contains', value: 'parking', ignoreCase: true }],
            action: { kind: 'reply', text: `Parking is free. {{ event.data.${field} }}` },
          },
          ...current.rules.rules,
        ],
      },
    });
    const { job } = await guestMessage(w, 'Is there parking?');
    expect(await run(job, deps(w))).toMatchObject({ action: 'answered' });
    const turn = await turnOf(w, job.turnId);
    const match = readJevMatch(turn.jevMatch);
    expect(match).toMatchObject({ ruleId: 'parking', position: 1 });
    expect(match?.warnings[0]?.length).toBe(JEV_LIMITS.warningChars);
    expect((await ledgerOfTurn(w, job.turnId)).map((l) => l.summary)).toEqual([
      'Front desk rules replied by rule 1',
    ]);
  });
});
