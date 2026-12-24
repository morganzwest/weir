// Replies written live (D-272, D-273) against the real infra/postgres image: an agent turn that
// answers in a web chat conversation without offering tools streams its reply onto the turn row
// (unmasked, never a partial placeholder) and wakes the workspace's streams; the conversation
// message then replaces it. A failure part way marks the partial text discarded and the guest
// gets the existing fallback copy; a retried attempt starts clean.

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
  agentContracts,
  agentTurns,
  closeDatabase,
  configureDatabase,
  conversationMessages,
  runMigrations,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { ModelProviderError } from '@weir/providers';
import { AGENT_TURN_COPY, type AgentTurnJob, QUEUE_NAMES, signUpSchema } from '@weir/schemas';
import {
  createFakeClock,
  scriptedProviders,
  startPostgres,
  type TestPostgres,
  textReply,
} from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AgentTurnDeps, runAgentTurn } from './agent';
import { type ReplyStreamSink, turnReplySink } from './agent/reply-stream';
import { FakeQueue } from './test/harness';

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

const CONVERSATION = 'play-streamed-reply-0001';

interface World {
  tenant: TenantCtx;
  ws: string;
  agentId: AgentId;
  queue: FakeQueue;
}

let counter = 0;
/** The sample Guest Experience agent with no contracts granted, so its answers offer no tools. */
async function world(options: { contracts?: boolean } = {}): Promise<World> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@streams.example`,
      password: 'correct horse battery staple',
      organisationName: `Arvel streams ${counter}`,
      terms: true,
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
  if (!options.contracts) {
    await withTenant(tenant, (tx) =>
      tx.delete(agentContracts).where(eq(agentContracts.agentId, guest.agentId as AgentId)),
    );
  }
  return {
    tenant,
    ws: created.workspaceId,
    agentId: guest.agentId as AgentId,
    queue: new FakeQueue(clock),
  };
}

async function guestMessage(w: World, message: string): Promise<AgentTurnJob> {
  clock.advance(60_000);
  const result = await publish(
    w.tenant,
    {
      workspaceId: w.ws as never,
      name: 'guest.message.received',
      data: {
        conversationId: CONVERSATION,
        channel: 'Web chat',
        guestName: 'Amelia Hart',
        reservationId: 'AA-24811',
        message,
      },
      source: { kind: 'human', id: w.tenant.userId as string, label: 'Morgan West' },
      principal: { kind: 'session', userId: w.tenant.userId as never },
      meta: { conversationId: CONVERSATION },
    },
    { clock, router: createFlowRouter({ queue: w.queue }) },
  );
  expect(result.accepted).toBe(true);
  const job = w.queue.jobs
    .filter((j) => j.queue === QUEUE_NAMES.agentTurn)
    .map((j) => j.data as AgentTurnJob)
    .find((d) => d.eventId === result.event.id && d.agentId === w.agentId);
  if (!job) throw new Error('no agent.turn job');
  return job;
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

async function repliesOf(w: World, turnId: string) {
  const rows = await withTenant(w.tenant, (tx) =>
    tx
      .select({ body: conversationMessages.body })
      .from(conversationMessages)
      .where(
        and(
          eq(conversationMessages.conversationId, CONVERSATION),
          eq(conversationMessages.turnId, turnId as AgentTurnId),
        ),
      ),
  );
  return rows.map((r) => r.body);
}

const key = {
  resolve: async (_orgId: string, provider: string) => ({
    provider,
    apiKey: `test-key-${provider}`,
    routing: 'eu',
    endpoint: null,
  }),
} as AgentTurnDeps['keys'];

/** What the turn row held after each live write. */
interface Seen {
  kind: 'write' | 'discard';
  state: string | null;
  text: string | null;
}

function depsFor(w: World, providers: ReturnType<typeof scriptedProviders>, seen: Seen[]) {
  const deps: AgentTurnDeps = {
    keys: key,
    adapters: (provider) => providers.adapters[provider],
    fakeProviders: false,
    queue: w.queue,
    clock,
    replySink: (live) => {
      const real: ReplyStreamSink = turnReplySink(live.tenant, live.turnId, live.workspaceId);
      const look = async (kind: Seen['kind']) => {
        const row = await turnOf(w, live.turnId);
        seen.push({ kind, state: row.streamState, text: row.streamText });
      };
      return {
        write: async (text) => {
          await real.write(text);
          await look('write');
        },
        discard: async () => {
          await real.discard();
          await look('discard');
        },
      };
    },
  };
  return deps;
}

describe('replies written live (D-272)', () => {
  it('streams an answer onto the turn, unmasked, and the message replaces it', async () => {
    const w = await world();
    const reply =
      'Hi [guestName.first], check-in is from 15:00 and early check-in from 08:00 costs £25.';
    const providers = scriptedProviders([textReply(reply)]);
    const seen: Seen[] = [];
    const job = await guestMessage(w, 'Hi, I am Amelia Hart. When is check-in?');
    expect(
      await runAgentTurn(job, depsFor(w, providers, seen), { lastAttempt: false, signal }),
    ).toMatchObject({ kind: 'completed', action: 'answered', delivered: true });

    const final = 'Hi Amelia, check-in is from 15:00 and early check-in from 08:00 costs £25.';
    // The model saw no tools and was streamed; the prompt was masked.
    expect(providers.calls.filter((c) => c.kind === 'complete')).toEqual([
      expect.objectContaining({ tools: [], stream: true }),
    ]);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const step of seen) {
      expect(step.state).toBe('writing');
      expect(final.startsWith(step.text ?? '')).toBe(true);
      expect(step.text).not.toContain('[guestName');
    }
    expect(seen.at(-1)?.text).toBe(final);

    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      status: 'completed',
      reply: final,
      streamState: 'done',
      streamText: null,
    });
    expect(await repliesOf(w, job.turnId)).toEqual([final]);
  });

  it('marks partial text discarded on a failure part way, then sends the fallback copy', async () => {
    const w = await world();
    const providers = scriptedProviders([
      {
        deltas: ['Check-in is ', 'from 15:00 and '],
        error: new ModelProviderError('anthropic', 'overloaded', { operation: 'complete' }),
      },
    ]);
    const seen: Seen[] = [];
    const job = await guestMessage(w, 'When is check-in?');
    expect(
      await runAgentTurn(job, depsFor(w, providers, seen), { lastAttempt: true, signal }),
    ).toMatchObject({ action: 'failed' });

    expect(seen.map((s) => s.kind)).toContain('write');
    expect(seen.at(-1)).toEqual({ kind: 'discard', state: 'discarded', text: null });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({
      action: 'failed',
      reply: AGENT_TURN_COPY.failedReply,
      streamState: 'discarded',
      streamText: null,
    });
    expect(await repliesOf(w, job.turnId)).toEqual([AGENT_TURN_COPY.failedReply]);
  });

  it('a retried attempt starts clean and streams again', async () => {
    const w = await world();
    const providers = scriptedProviders([
      {
        deltas: ['Check-in '],
        error: new ModelProviderError('anthropic', 'overloaded', { operation: 'complete' }),
      },
      textReply('Check-in is from 15:00.'),
    ]);
    const seen: Seen[] = [];
    const job = await guestMessage(w, 'When is check-in?');
    const deps = depsFor(w, providers, seen);
    await expect(runAgentTurn(job, deps, { lastAttempt: false, signal })).rejects.toBeInstanceOf(
      ModelProviderError,
    );
    expect((await turnOf(w, job.turnId)).streamState).toBe('discarded');

    expect(await runAgentTurn(job, deps, { lastAttempt: true, signal })).toMatchObject({
      action: 'answered',
    });
    const turn = await turnOf(w, job.turnId);
    expect(turn).toMatchObject({ streamState: 'done', streamText: null });
    expect(await repliesOf(w, job.turnId)).toEqual(['Check-in is from 15:00.']);
  });

  it('does not stream a call that offers tools, even when it answers in text', async () => {
    const w = await world({ contracts: true });
    const providers = scriptedProviders([textReply('Check-in is from 15:00.')]);
    const seen: Seen[] = [];
    const job = await guestMessage(w, 'When is check-in?');
    expect(
      await runAgentTurn(job, depsFor(w, providers, seen), { lastAttempt: false, signal }),
    ).toMatchObject({ action: 'answered' });
    const [call] = providers.calls.filter((c) => c.kind === 'complete');
    expect(call).toMatchObject({ kind: 'complete' });
    expect(call && 'stream' in call ? call.stream : undefined).toBeUndefined();
    expect(call && 'tools' in call ? call.tools.length : 0).toBeGreaterThan(0);
    expect(seen).toEqual([]);
    expect(await turnOf(w, job.turnId)).toMatchObject({
      streamState: null,
      streamText: null,
      reply: 'Check-in is from 15:00.',
    });
  });
});
