// Agent turns end to end (BUILD_PLAN T3.8, SPEC FR-22 #4, FR-43, FR-45, FR-47, FR-48, §7.2, D-22,
// D-24, D-25, D-123) against the real infra/postgres image: a guest message published through the
// gateway queues a turn for the subscribed sample agent; the worker retrieves knowledge and the
// live reservation, masks personal data, calls the scripted fake model and either publishes the
// contract event (hop + 1, same correlation, caused by the message, meta.viaTurn) and replies, or
// is blocked and replies with the D-24 fallback. Budget, pause and the fallback model are covered.
// With the workspace's free-text detector on, names and addresses in the message are masked too
// (D-268).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AgentActor,
  type ContractActor,
  seedSampleAgents,
  seedSampleContracts,
  signUpOwner,
} from '@weir/core';
import {
  type AgentId,
  type AgentTurnId,
  agentKnowledge,
  agents,
  agentTurns,
  closeDatabase,
  configureDatabase,
  conversationMessages,
  type EventId,
  knowledgeDocuments,
  knowledgeSources,
  newId,
  orgSettings,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter, type PublishInput, publish, type Router } from '@weir/gateway';
import { adapterEmbedder, ingestDocument, readDocument } from '@weir/knowledge';
import {
  type CompletionRequest,
  createModelAdapter,
  fakeModelAdapter,
  priceBookFrom,
  type Transport,
} from '@weir/providers';
import {
  AGENT_TURN_COPY,
  AGENT_TURN_LIMITS,
  type AgentTurnJob,
  KEPT_FROM_AGENT_NOTE,
  QUEUE_NAMES,
  signUpSchema,
} from '@weir/schemas';
import {
  createFakeClock,
  failingReply,
  scriptedProviders,
  startPostgres,
  type TestPostgres,
  textReply,
  toolCallReply,
} from '@weir/testing';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AgentTurnDeps, cancelUnfinishedTurns, runAgentTurn } from './agent';
import { CHECKIN_TOOL, TURN_WIRE } from './agent/fixtures/turn-wire';
import { readHistory, readTurn } from './agent/turn-store';
import { createKnowledgeRetriever } from './knowledge-retrieval';
import type { ProviderKeyResolver } from './provider-keys';
import { FakeQueue, linearFlow, publishFlow, trigger } from './test/harness';

const { events, ledgerEntries, policies } = schema;

const FIXTURE = join(
  import.meta.dirname,
  '..',
  '..',
  'knowledge',
  'fixtures',
  'nqg',
  'Check-in policy.md',
);
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const signal = new AbortController().signal;
let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const GUEST = 'Amelia Hart';
const RESERVATION = 'AA-24811';
const CONVERSATION = 'conv-amelia';

interface World {
  tenant: TenantCtx;
  ws: string;
  agentId: AgentId;
  queue: FakeQueue;
}

let counter = 0;
async function world(): Promise<World> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@turns.example`,
      password: 'correct horse battery staple',
      organisationName: `Arvel ${counter}`,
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
  const contracts = await seedSampleContracts(actor, created.workspaceId, 'arvel');
  const seeded = await seedSampleAgents(actor, created.workspaceId, 'arvel', contracts);
  const guest = seeded.find((a) => a.key === 'guest');
  if (!guest) throw new Error('Guest Experience was not seeded');
  return {
    tenant,
    ws: created.workspaceId,
    agentId: guest.agentId as AgentId,
    queue: new FakeQueue(clock),
  };
}

/** Indexes the NQG check-in policy and grants it to the agent (D-121, D-122). */
async function grantCheckInPolicy(w: World): Promise<void> {
  const bytes = new Uint8Array(readFileSync(FIXTURE));
  const sourceId = newId('ks');
  const documentId = newId('kdoc');
  const ws = w.ws as never;
  await withTenant(w.tenant, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id: sourceId,
      orgId: w.tenant.orgId,
      workspaceId: ws,
      name: 'Check-in policy',
      docCount: 1,
    });
    await tx.insert(knowledgeDocuments).values({
      id: documentId,
      orgId: w.tenant.orgId,
      workspaceId: ws,
      sourceId,
      externalId: 'Check-in policy.md',
      title: 'Check-in policy',
      checksum: createHash('sha256').update(bytes).digest('hex'),
      mediaType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      content: bytes,
    });
    await tx.insert(agentKnowledge).values({
      agentId: w.agentId,
      sourceId,
      orgId: w.tenant.orgId,
      workspaceId: ws,
    });
    // D-22: the live reservation lookup.
    const liveId = newId('ks');
    await tx.insert(knowledgeSources).values({
      id: liveId,
      orgId: w.tenant.orgId,
      workspaceId: ws,
      name: 'PMS reservations',
      kind: 'live',
      plugin: 'pms',
      status: 'indexed',
      config: { connector: 'pms', object: 'reservation', key: '{{ event.data.reservationId }}' },
    });
    await tx.insert(agentKnowledge).values({
      agentId: w.agentId,
      sourceId: liveId,
      orgId: w.tenant.orgId,
      workspaceId: ws,
    });
  });
  const embedder = adapterEmbedder(fakeModelAdapter('openai'), {
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    automatic: true,
  });
  const outcome = await ingestDocument(
    { sourceId, documentId, generation: 1 },
    { readDocument, embedderFor: async () => embedder, now: () => clock.now().toISOString() },
    { lastAttempt: false, signal },
  );
  expect(outcome.kind).toBe('indexed');
}

const anthropicKey: ProviderKeyResolver = {
  resolve: async (_orgId, provider) => ({
    provider,
    apiKey: `test-key-${provider}`,
    routing: 'eu',
    endpoint: null,
  }),
};

function turnDeps(w: World, providers: ReturnType<typeof scriptedProviders>): AgentTurnDeps {
  return {
    keys: anthropicKey,
    adapters: (provider) => providers.adapters[provider],
    fakeProviders: false,
    retriever: createKnowledgeRetriever({
      keys: { resolve: async () => null },
      adapters: (provider) => fakeModelAdapter(provider),
      fakeProviders: true,
    }),
    queue: w.queue,
    clock,
  };
}

/** Publishes a guest message as the web chat would and returns the agent's queued turn job. */
async function guestMessage(
  w: World,
  message: string,
  conversationId = CONVERSATION,
): Promise<{ eventId: EventId; correlationId: string; job: AgentTurnJob }> {
  clock.advance(60_000);
  const input: PublishInput = {
    workspaceId: w.ws as never,
    name: 'guest.message.received',
    data: {
      conversationId,
      channel: 'webchat',
      guestName: GUEST,
      reservationId: RESERVATION,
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
    .find((d) => d.eventId === result.event.id && d.agentId === w.agentId);
  if (!job) throw new Error('no agent.turn job for Guest Experience');
  return { eventId: result.event.id as EventId, correlationId: result.event.correlationId, job };
}

async function turnOf(w: World, turnId: string) {
  const [row] = await withTenant(w.tenant, (tx) =>
    tx
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.id, turnId as AgentTurnId)),
  );
  if (!row) throw new Error('turn not found');
  return row;
}

async function eventOf(w: World, id: string) {
  const [row] = await withTenant(w.tenant, (tx) =>
    tx
      .select()
      .from(events)
      .where(eq(events.id, id as EventId)),
  );
  if (!row) throw new Error('event not found');
  return row;
}

async function ledgerOfTurn(w: World, turnId: string) {
  const rows = await withTenant(w.tenant, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        actor: ledgerEntries.actor,
        payload: ledgerEntries.payload,
        correlationId: ledgerEntries.correlationId,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, w.ws as never))
      .orderBy(asc(ledgerEntries.seq)),
  );
  return rows.filter((r) => (r.payload as { turnId?: string }).turnId === turnId);
}

async function repliesOf(w: World, turnId: string) {
  return withTenant(w.tenant, (tx) =>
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
}

const run = (job: AgentTurnJob, deps: AgentTurnDeps, lastAttempt = false) =>
  runAgentTurn(job, deps, { lastAttempt, signal });

describe('agent turns (T3.8)', () => {
  it('turns a guest early check-in message into a contract event and a reply', async () => {
    const w = await world();
    await grantCheckInPolicy(w);
    let seen: CompletionRequest | undefined;
    const providers = scriptedProviders([
      (request) => {
        seen = request;
        return toolCallReply(
          'guest.checkin.early_request',
          {
            reservationId: RESERVATION,
            guestName: '[guestName]',
            requestedTime: '11:00',
            reason: 'Flight lands early',
            conversationId: CONVERSATION,
          },
          {
            text: "Thanks [guestName.first], I've asked the team about 11:00 and will update you here.",
          },
        );
      },
    ]);
    const deps = turnDeps(w, providers);
    const message = `Hi, it's ${GUEST}. Could I check in early, at 11:00 tomorrow? Our flight lands early.`;
    const { eventId, correlationId, job } = await guestMessage(w, message);

    const outcome = await run(job, deps);
    expect(outcome).toEqual({ kind: 'completed', action: 'called_contract', delivered: true });

    // FR-45: the provider saw placeholders, never the guest's name; tools are granted contracts.
    expect(seen).toBeDefined();
    const sent = JSON.stringify(seen);
    expect(sent).not.toContain('Amelia');
    expect(sent).not.toContain('Hart');
    expect(sent).toContain('[guestName]');
    expect(seen?.tools?.map((t) => t.name).sort()).toEqual([
      'billing.refund.request',
      'guest.checkin.early_request',
      'guest.issue.report',
    ]);
    expect(seen?.system).toContain('Standard check-in');
    expect(seen?.system).toContain('## Reservation record');
    expect(seen?.system).toContain('Shoreditch 4.12');

    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      status: 'completed',
      action: 'called_contract',
      intent: 'contract',
      contractName: 'guest.checkin.early_request',
      contractVersion: 3,
      conversationId: CONVERSATION,
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      fallback: false,
      tokensIn: 120,
      tokensOut: 40,
      attempts: 1,
    });
    expect(turn.piiMasked).toBeGreaterThan(0);
    expect(turn.systemPromptHash).toMatch(/^[0-9a-f]{64}$/);
    const retrieved = turn.retrieved as { kind: string; title?: string; ref?: string }[];
    expect(retrieved.some((r) => r.kind === 'chunk')).toBe(true);
    expect(retrieved).toContainEqual(
      expect.objectContaining({ kind: 'live', ref: `live:${RESERVATION}` }),
    );

    // FR-43: the contract event, as the agent, hop + 1, same correlation, caused by the message.
    const call = await eventOf(w, turn.callEventId as string);
    expect(call).toMatchObject({
      name: 'guest.checkin.early_request',
      status: 'accepted',
      hop: 1,
      correlationId,
      causationId: eventId,
      contractVersion: 3,
      source: { kind: 'agent', id: w.agentId, label: 'Guest Experience' },
      meta: { viaTurn: job.turnId, conversationId: CONVERSATION },
    });
    // Unmasked inside the tenant.
    expect(call.data).toMatchObject({ guestName: GUEST, requestedTime: '11:00' });
    const budget = (call.checks as { k: string; ok: boolean; d: string }[]).find(
      (c) => c.k === 'Budget',
    );
    expect(budget).toEqual({ k: 'Budget', ok: true, d: '£0.00 of £40.00 daily budget used' });

    // The reply, in the conversation, unmasked.
    const replies = await repliesOf(w, job.turnId);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      direction: 'outbound',
      channel: 'webchat',
      body: "Thanks Amelia, I've asked the team about 11:00 and will update you here.",
      idempotencyKey: `turn:${job.turnId}`,
    });
    expect(turn.replyMessageId).toBe(replies[0]?.id);

    // agent.turn: IDs, lengths and a hash; never the guest's words or name.
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(ledger.map((l) => [l.type, l.summary])).toEqual([
      ['agent.turn', 'Guest Experience called guest.checkin.early_request'],
    ]);
    expect(ledger[0]?.correlationId).toBe(correlationId);
    expect(ledger[0]?.actor).toEqual({ kind: 'agent', id: w.agentId, label: 'Guest Experience' });
    const payload = JSON.stringify(ledger[0]?.payload);
    expect(payload).not.toMatch(/Amelia|Hart|flight|11:00|Shoreditch|AA-24811/i);
    expect(ledger[0]?.payload).toMatchObject({
      action: 'called_contract',
      callEventId: turn.callEventId,
      messageChars: message.length,
      replyChars: replies[0]?.body.length,
    });

    // The same job again (a pg-boss retry after a crash) changes nothing.
    expect(await run(job, deps)).toEqual({ kind: 'already_completed' });
    expect(providers.calls.filter((c) => c.kind === 'complete')).toHaveLength(1);
  });

  it('blocks a contract the agent is not granted and replies with the fallback message (D-24)', async () => {
    const w = await world();
    const providers = scriptedProviders([
      toolCallReply(
        'booking.amend',
        { reservationId: RESERVATION, arrival: '2026-12-06' },
        { text: 'Done, your booking now starts tomorrow.' },
      ),
    ]);
    const { job } = await guestMessage(w, 'Can you move my booking to start tomorrow?');
    expect(await run(job, turnDeps(w, providers))).toEqual({
      kind: 'completed',
      action: 'blocked',
      delivered: true,
    });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({ action: 'blocked', contractName: 'booking.amend' });
    expect(turn.reason).toBe('Permission denied: Guest Experience is not granted booking.amend');
    const blocked = await eventOf(w, turn.callEventId as string);
    expect(blocked).toMatchObject({ name: 'booking.amend', status: 'blocked', hop: 1 });
    const replies = await repliesOf(w, job.turnId);
    // The model's promise is never sent.
    expect(replies.map((r) => r.body)).toEqual([AGENT_TURN_COPY.fallbackReply]);
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(ledger.map((l) => l.summary)).toEqual([
      'Guest Experience was blocked calling booking.amend',
    ]);
  });

  it('saves a contract call decision in the publish transaction, accepted or blocked (review finding)', async () => {
    const w = await world();
    const providers = scriptedProviders([
      toolCallReply(
        'guest.checkin.early_request',
        {
          reservationId: RESERVATION,
          guestName: GUEST,
          requestedTime: '11:00',
          reason: 'Flight lands early',
          conversationId: CONVERSATION,
        },
        { text: 'Asked the team.' },
      ),
      toolCallReply('booking.amend', { reservationId: RESERVATION, arrival: '2026-12-06' }),
    ]);
    // What the turn row holds inside the publish transaction, as the contract event is stored.
    const inTx: { eventId: string; action: string | null; callEventId: string | null }[] = [];
    const turnInTx = async (tx: Parameters<Router['route']>[0], event: { id: string }) => {
      const [row] = await tx
        .select({ action: agentTurns.action, callEventId: agentTurns.callEventId })
        .from(agentTurns)
        .where(eq(agentTurns.callEventId, event.id as EventId));
      inTx.push({
        eventId: event.id,
        action: row?.action ?? null,
        callEventId: row?.callEventId ?? null,
      });
    };
    const flowRouter = createFlowRouter({ queue: w.queue });
    const deps: AgentTurnDeps = {
      ...turnDeps(w, providers),
      gateway: {
        router: {
          async route(tx, tenant, event) {
            await turnInTx(tx, event);
            return flowRouter.route(tx, tenant, event);
          },
        },
        onBlocked: (tx, _tenant, event) => turnInTx(tx, event),
      },
    };

    const accepted = await guestMessage(w, 'Could I check in early?');
    expect(await run(accepted.job, deps)).toMatchObject({ action: 'called_contract' });
    const blocked = await guestMessage(w, 'Can you move my booking?');
    expect(await run(blocked.job, deps)).toMatchObject({ action: 'blocked' });

    const calls = inTx.filter(
      (c) => c.eventId !== accepted.eventId && c.eventId !== blocked.eventId,
    );
    expect(calls).toEqual([
      {
        eventId: (await turnOf(w, accepted.job.turnId)).callEventId,
        action: 'called_contract',
        callEventId: (await turnOf(w, accepted.job.turnId)).callEventId,
      },
      {
        eventId: (await turnOf(w, blocked.job.turnId)).callEventId,
        action: 'blocked',
        callEventId: (await turnOf(w, blocked.job.turnId)).callEventId,
      },
    ]);
  });

  it('blocks a tool that is not a contract at once and keeps the usage (review finding, D-127)', async () => {
    const w = await world();
    const providers = scriptedProviders([
      toolCallReply('refund_issue', { amount: 100 }, { text: 'Refunded.' }),
    ]);
    const { job } = await guestMessage(w, 'Please refund me.');
    expect(await run(job, turnDeps(w, providers))).toEqual({
      kind: 'completed',
      action: 'blocked',
      delivered: true,
    });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      action: 'blocked',
      reason: AGENT_TURN_COPY.reasons.unknownTool,
      contractName: null,
      callEventId: null,
      tokensIn: 120,
      tokensOut: 40,
      attempts: 1,
    });
    expect(providers.calls.filter((c) => c.kind === 'complete')).toHaveLength(1);
    const replies = await repliesOf(w, job.turnId);
    expect(replies.map((r) => r.body)).toEqual([AGENT_TURN_COPY.fallbackReply]);
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(ledger.map((l) => l.summary)).toEqual([
      'Guest Experience was blocked calling a tool that is not a contract',
    ]);
  });

  it('answers from knowledge when the model replies in text', async () => {
    const w = await world();
    await grantCheckInPolicy(w);
    const providers = scriptedProviders([
      textReply('Standard check-in is from 15:00 [1]. Early check-in depends on the cleaning.'),
    ]);
    const { job } = await guestMessage(w, 'What time is check-in?');
    expect(await run(job, turnDeps(w, providers))).toMatchObject({ action: 'answered' });
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(ledger[0]?.summary).toMatch(/^Guest Experience answered from knowledge \(.+\)$/);
    const replies = await repliesOf(w, job.turnId);
    expect(replies[0]?.body).toContain('15:00');
  });

  it('charges a turn on an unpriced model at the price list ceiling and marks it (review finding, D-129)', async () => {
    const w = await world();
    // The agent's claude-sonnet-5-5 has no price here; the ceiling is £0.012 in and £0.06 out.
    const prices = priceBookFrom([
      {
        provider: 'openai',
        model: 'gpt-5',
        kind: 'chat',
        inPer1kGbp: '0.001',
        outPer1kGbp: '0.06',
        effectiveFrom: '2026-12-01T00:00:00.000Z',
      },
      {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        kind: 'chat',
        inPer1kGbp: '0.012',
        outPer1kGbp: '0.008',
        effectiveFrom: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const providers = scriptedProviders([textReply('Hello.', { in: 1000, out: 1000 })], {
      prices,
    });
    const deps: AgentTurnDeps = { ...turnDeps(w, providers), prices: async () => prices };
    const { job } = await guestMessage(w, 'Hello');
    expect(await run(job, deps)).toMatchObject({ action: 'answered' });
    const turn = await turnOf(w, job.turnId);
    expect({ cost: turn.costMicroPence, unknown: turn.costUnknown }).toEqual({
      cost: 7_200_000,
      unknown: true,
    });
    const [entry] = await ledgerOfTurn(w, job.turnId);
    expect(entry?.payload).toMatchObject({ costMicroPence: 7_200_000, costUnknown: true });
  });

  it('sends the history of the conversation with the next turn', async () => {
    const w = await world();
    let seen: CompletionRequest | undefined;
    const providers = scriptedProviders([
      textReply('Hello [guestName.first], how can I help?'),
      (request) => {
        seen = request;
        return textReply('Of course.');
      },
    ]);
    const deps = turnDeps(w, providers);
    const first = await guestMessage(w, `Hello, this is ${GUEST}.`);
    await run(first.job, deps);
    const second = await guestMessage(w, 'Is there parking?');
    await run(second.job, deps);
    expect(seen?.messages).toEqual([
      { role: 'user', content: 'Hello, this is [guestName].' },
      { role: 'assistant', content: 'Hello [guestName.first], how can I help?' },
      { role: 'user', content: 'Is there parking?' },
    ]);
  });

  it('masks names, addresses and card numbers in free text when the detector is on, and unmasks the reply (D-268)', async () => {
    const w = await world();
    const seen: CompletionRequest[] = [];
    const providers = scriptedProviders([
      (request) => {
        seen.push(request);
        return textReply('Of course, I will add Oliver.');
      },
      (request) => {
        seen.push(request);
        return textReply('Noted [person.first], we will post it to [address], [postcode].');
      },
    ]);
    const deps = turnDeps(w, providers);
    // Off by default: only the known fields and patterns are masked.
    const first = await guestMessage(w, 'Please add my partner Oliver Bennett to the booking.');
    await run(first.job, deps);
    expect(JSON.stringify(seen[0])).toContain('Oliver Bennett');

    await withTenant(w.tenant, (tx) =>
      tx
        .update(policies)
        .set({ piiDetect: true })
        .where(eq(policies.workspaceId, w.ws as never)),
    );
    const second = await guestMessage(
      w,
      'Please send the invoice to 14 Hackney Road, London E2 7NX. Card 4111 1111 1111 1111.',
    );
    expect(await run(second.job, deps)).toMatchObject({ action: 'answered' });
    const sent = JSON.stringify(seen[1]);
    for (const value of ['Oliver', 'Bennett', 'Hackney Road', 'E2 7NX', '4111']) {
      expect(sent).not.toContain(value);
    }
    // The history and the new message are masked with the same placeholders throughout.
    expect(seen[1]?.messages).toEqual([
      { role: 'user', content: 'Please add my partner [person] to the booking.' },
      { role: 'assistant', content: 'Of course, I will add [person.first].' },
      {
        role: 'user',
        content: 'Please send the invoice to [address], London [postcode]. Card [card].',
      },
    ]);
    const turn = await turnOf(w, second.job.turnId);
    expect(turn.reply).toBe('Noted Oliver, we will post it to 14 Hackney Road, E2 7NX.');
    expect(turn.piiMasked).toBeGreaterThanOrEqual(4);
  });

  it('keeps the newest messages of a long conversation, oldest first (review finding)', async () => {
    const w = await world();
    const exchanges = 60;
    for (let i = 1; i <= exchanges; i += 1) {
      const { job } = await guestMessage(w, `Question ${i}`);
      const sentAt = new Date(clock.now().getTime() + 1_000).toISOString();
      await withTenant(w.tenant, (tx) =>
        tx.insert(conversationMessages).values({
          id: newId('msg'),
          orgId: w.tenant.orgId,
          workspaceId: w.ws as never,
          conversationId: CONVERSATION,
          channel: 'webchat',
          direction: 'outbound',
          body: `Answer ${i}`,
          turnId: job.turnId as AgentTurnId,
          idempotencyKey: `turn:${job.turnId}`,
          sentAt,
        }),
      );
    }
    const last = await guestMessage(w, 'The latest question');
    const history = await withTenant(w.tenant, async (tx) => {
      const turn = await readTurn(tx, last.job.turnId as AgentTurnId);
      if (!turn) throw new Error('turn not found');
      return readHistory(tx, turn, AGENT_TURN_LIMITS.historyMessages);
    });
    expect(history).toHaveLength(AGENT_TURN_LIMITS.historyMessages);
    const first = exchanges - AGENT_TURN_LIMITS.historyMessages / 2 + 1;
    const expected = [];
    for (let i = first; i <= exchanges; i += 1) {
      expected.push({ role: 'user', content: `Question ${i}` });
      expected.push({ role: 'assistant', content: `Answer ${i}` });
    }
    expect(history).toEqual(expected);
  });

  it("knows only the guest's own conversation, never another guest's (FR-43)", async () => {
    const w = await world();
    let seen: CompletionRequest | undefined;
    const providers = scriptedProviders([
      textReply('Your code is on its way.'),
      (request) => {
        seen = request;
        return textReply('Hello.');
      },
    ]);
    const deps = turnDeps(w, providers);
    // Another guest, in the same workspace, on another conversation.
    const other = await guestMessage(w, 'My booking is QX-9999, room 4.12.', 'conv-other-guest');
    await run(other.job, deps);
    const mine = await guestMessage(w, 'Hi, is breakfast included?');
    await run(mine.job, deps);
    expect(seen?.messages).toEqual([{ role: 'user', content: 'Hi, is breakfast included?' }]);
    expect(JSON.stringify(seen)).not.toContain('QX-9999');
  });

  it('never shows the agent a flow message kept from it, only that one was sent (D-211)', async () => {
    const w = await world();
    const harnessTenant = {
      orgId: w.tenant.orgId,
      userId: w.tenant.userId as never,
      ws: w.ws as never,
      ctx: w.tenant,
    };
    const definition = linearFlow([
      {
        id: 'n2',
        type: 'message',
        name: 'Send the access code',
        cfg: { channel: 'conversation', to: CONVERSATION, template: 'x', keepFromAgent: true },
      },
      {
        id: 'n3',
        type: 'message',
        name: 'Say it is on its way',
        cfg: { channel: 'conversation', to: CONVERSATION, template: 'y' },
      },
    ]);
    await publishFlow(harnessTenant, definition, { name: 'Access code' });
    const [runId] = await trigger(harnessTenant, clock, w.queue);
    if (!runId) throw new Error('no run');
    const first = await guestMessage(w, 'I need the access code.');
    const sentAt = (offset: number) => new Date(clock.now().getTime() + offset).toISOString();
    await withTenant(w.tenant, (tx) =>
      tx.insert(conversationMessages).values([
        {
          id: newId('msg'),
          orgId: w.tenant.orgId,
          workspaceId: w.ws as never,
          conversationId: CONVERSATION,
          channel: 'webchat',
          direction: 'outbound',
          body: 'Your door code is 4831.',
          runId,
          nodeId: 'n2',
          idempotencyKey: `${runId}:n2:1`,
          sentAt: sentAt(1_000),
        },
        {
          id: newId('msg'),
          orgId: w.tenant.orgId,
          workspaceId: w.ws as never,
          conversationId: CONVERSATION,
          channel: 'webchat',
          direction: 'outbound',
          body: 'We have sent your code.',
          runId,
          nodeId: 'n3',
          idempotencyKey: `${runId}:n3:1`,
          sentAt: sentAt(2_000),
        },
      ]),
    );
    const last = await guestMessage(w, 'What was the code again?');
    const history = await withTenant(w.tenant, async (tx) => {
      const turn = await readTurn(tx, last.job.turnId as AgentTurnId);
      if (!turn) throw new Error('turn not found');
      return readHistory(tx, turn, AGENT_TURN_LIMITS.historyMessages);
    });
    expect(first.job.turnId).toBeTruthy();
    expect(history).toEqual([
      { role: 'user', content: 'I need the access code.' },
      { role: 'assistant', content: KEPT_FROM_AGENT_NOTE, from: 'flow' },
      { role: 'assistant', content: 'We have sent your code.', from: 'flow' },
    ]);
    expect(JSON.stringify(history)).not.toContain('4831');
  });

  it('stops an agent at its daily budget without calling the model (FR-22 #4, D-24)', async () => {
    const w = await world();
    const providers = scriptedProviders([textReply('First answer.', { in: 10, out: 5 })]);
    const deps = turnDeps(w, providers);
    const first = await guestMessage(w, 'Hello');
    await run(first.job, deps);
    // £1.50 spent against a £1 budget.
    await withTenant(w.tenant, async (tx) => {
      await tx
        .update(agentTurns)
        .set({ costMicroPence: 150_000_000 })
        .where(eq(agentTurns.id, first.job.turnId as AgentTurnId));
      await tx.update(agents).set({ dailyBudgetPence: 100 }).where(eq(agents.id, w.agentId));
    });
    const second = await guestMessage(w, 'Can I check in early?');
    expect(await run(second.job, deps)).toMatchObject({ action: 'over_budget', delivered: true });
    expect(providers.calls.filter((c) => c.kind === 'complete')).toHaveLength(1);
    expect((await repliesOf(w, second.job.turnId)).map((r) => r.body)).toEqual([
      AGENT_TURN_COPY.fallbackReply,
    ]);
    const ledger = await ledgerOfTurn(w, second.job.turnId);
    expect(ledger.map((l) => l.summary)).toEqual([
      'Guest Experience reached its daily budget and sent the fallback reply',
    ]);
  });

  it('skips the queued turns of a paused agent (D-25)', async () => {
    const w = await world();
    const providers = scriptedProviders([]);
    const { job } = await guestMessage(w, 'Hello');
    await withTenant(w.tenant, (tx) =>
      tx.update(agents).set({ status: 'paused' }).where(eq(agents.id, w.agentId)),
    );
    expect(await run(job, turnDeps(w, providers))).toEqual({
      kind: 'completed',
      action: 'skipped',
      delivered: false,
    });
    expect(providers.calls).toEqual([]);
    expect(await repliesOf(w, job.turnId)).toEqual([]);
    expect((await ledgerOfTurn(w, job.turnId)).map((l) => l.summary)).toEqual([
      'Guest Experience skipped a turn: agent paused',
    ]);
  });

  it('settles the unfinished turns of a restored backup without a model call or a reply (ADR 0006)', async () => {
    const w = await world();
    const providers = scriptedProviders([]);
    const queued = (await guestMessage(w, 'Hello')).job;
    const decided = (await guestMessage(w, 'Are you there?')).job;
    // Decided before the backup, with the reply still to be sent.
    await withTenant(w.tenant, (tx) =>
      tx
        .update(agentTurns)
        .set({ status: 'running', action: 'answered', intent: 'reply', reply: 'Yes, hello.' })
        .where(eq(agentTurns.id, decided.turnId as AgentTurnId)),
    );
    const target = { orgId: w.tenant.orgId, workspaceId: w.ws } as never;
    const unfinished = (
      await withTenant(w.tenant, (tx) =>
        tx.select({ id: agentTurns.id, status: agentTurns.status }).from(agentTurns),
      )
    ).filter((t) => t.status !== 'completed').length;

    expect(await cancelUnfinishedTurns(target, clock)).toBe(unfinished);
    for (const job of [queued, decided]) {
      expect(await turnOf(w, job.turnId)).toMatchObject({
        status: 'completed',
        action: 'skipped',
        reason: 'Cancelled after a restore.',
        reply: null,
      });
      expect((await ledgerOfTurn(w, job.turnId)).map((l) => l.summary)).toEqual([
        'Guest Experience skipped a turn: cancelled after a restore',
      ]);
      // Its job is still in the restored queue: it must do nothing.
      expect(await run(job, turnDeps(w, providers))).toEqual({ kind: 'already_completed' });
      expect(await repliesOf(w, job.turnId)).toEqual([]);
    }
    expect(providers.calls).toEqual([]);
    expect(await cancelUnfinishedTurns(target, clock)).toBe(0);
  });

  it('retries an outage, then answers with the fallback model on the last attempt (FR-48)', async () => {
    const w = await world();
    await withTenant(w.tenant, (tx) =>
      tx
        .insert(orgSettings)
        .values({ orgId: w.tenant.orgId, fallbackProvider: 'openai', fallbackModel: 'gpt-5-mini' })
        .onConflictDoUpdate({
          target: orgSettings.orgId,
          set: { fallbackProvider: 'openai', fallbackModel: 'gpt-5-mini' },
        }),
    );
    const providers = scriptedProviders([
      failingReply('anthropic', 'overloaded'),
      failingReply('anthropic', 'overloaded'),
      textReply('Check-in is from 15:00.'),
    ]);
    const deps = turnDeps(w, providers);
    const { job } = await guestMessage(w, 'What time is check-in?');
    await expect(run(job, deps)).rejects.toMatchObject({ kind: 'overloaded' });
    expect((await turnOf(w, job.turnId)).status).toBe('running');
    expect(await run(job, deps, true)).toMatchObject({ action: 'answered' });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      fallback: true,
      provider: 'openai',
      model: 'gpt-5-mini',
      attempts: 2,
    });
    const ledger = await ledgerOfTurn(w, job.turnId);
    expect(ledger.map((l) => l.type)).toEqual(['agent.fallback', 'agent.turn']);
    expect(ledger[0]?.payload).toMatchObject({
      fromProvider: 'anthropic',
      fromModel: 'claude-sonnet-5-5',
      toProvider: 'openai',
      toModel: 'gpt-5-mini',
    });
  });

  it('fails the turn with the failed reply when the outage outlasts every attempt and there is no fallback', async () => {
    const w = await world();
    const providers = scriptedProviders([failingReply('anthropic', 'overloaded')]);
    const { job } = await guestMessage(w, 'Hello?');
    expect(await run(job, turnDeps(w, providers), true)).toMatchObject({ action: 'failed' });
    expect((await repliesOf(w, job.turnId)).map((r) => r.body)).toEqual([
      AGENT_TURN_COPY.failedReply,
    ]);
    const turn = await turnOf(w, job.turnId);
    expect(turn.reason).toBe('Anthropic is unavailable right now. Try again in a moment.');
  });

  it('names the provider and the fix when the key is refused, without retrying (R5)', async () => {
    const w = await world();
    const providers = scriptedProviders([failingReply('anthropic', 'auth', { status: 401 })]);
    const { job } = await guestMessage(w, 'Hello?');
    // Not retryable: the first attempt settles the turn as failed.
    expect(await run(job, turnDeps(w, providers), false)).toMatchObject({ action: 'failed' });
    const turn = await turnOf(w, job.turnId);
    expect(turn.reason).toBe('Anthropic refused the API key. Check it in Settings, Providers.');
  });
});

describe('agent turns over the recorded wire format of each provider (T3.8, D-118)', () => {
  it.each(TURN_WIRE.map((c) => [c.provider, c] as const))(
    '%s: masked request with granted tools, unmasked contract call and reply',
    async (provider, wire) => {
      const w = await world();
      await withTenant(w.tenant, (tx) =>
        tx
          .update(agents)
          .set({ provider: wire.provider, model: wire.model })
          .where(eq(agents.id, w.agentId)),
      );
      const sent: { url: string; body: string }[] = [];
      const transport: Transport = async (url, init) => {
        sent.push({ url, body: String(init.body) });
        return new Response(JSON.stringify(wire.response), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const deps: AgentTurnDeps = {
        keys: {
          resolve: async (_orgId, p) => ({
            provider: p,
            apiKey: `fixture-key-${p}`,
            routing: 'eu',
            endpoint: wire.endpoint ?? null,
          }),
        },
        adapters: (p, options) => createModelAdapter(p, { ...options, transport }),
        fakeProviders: false,
        queue: w.queue,
        clock,
      };
      const { job } = await guestMessage(
        w,
        `Hi, it's ${GUEST}. Could I check in at 11:00 tomorrow? Our flight lands early.`,
      );
      expect(await run(job, deps)).toEqual({
        kind: 'completed',
        action: 'called_contract',
        delivered: true,
      });

      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe(wire.url);
      const body = sent[0]?.body ?? '';
      expect(body).toContain(CHECKIN_TOOL);
      expect(body).toContain('[guestName]');
      expect(body).not.toMatch(/Amelia|Hart/);
      expect(body).not.toContain('booking_amend');
      expect(body).not.toContain(`fixture-key-${provider}`);

      const turn = await turnOf(w, job.turnId);
      expect(turn).toMatchObject({
        provider: wire.provider,
        model: wire.model,
        contractName: 'guest.checkin.early_request',
        tokensIn: wire.usage.in,
        tokensOut: wire.usage.out,
      });
      const call = await eventOf(w, turn.callEventId as string);
      expect(call.status).toBe('accepted');
      expect(call.data).toEqual({
        reservationId: RESERVATION,
        guestName: GUEST,
        requestedTime: '11:00',
        reason: 'Flight lands early',
        conversationId: CONVERSATION,
      });
      expect((await repliesOf(w, job.turnId)).map((r) => r.body)).toEqual([
        "Thanks Amelia, I've asked the team about 11:00.",
      ]);
    },
  );
});
