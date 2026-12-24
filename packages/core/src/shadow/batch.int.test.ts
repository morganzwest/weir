// Batch Shadow against the real migrations and roles (D-322, D-323): a pasted ticket list becomes a
// batch with its job and `agent.shadow_batch_started`; the job skips tickets it cannot read; a
// batch run again with the draft copies its runs' threads, waits while a ticket is still being
// replayed (the one-active-run rule), then queues runs that carry the batch and the frozen draft;
// the summary compares the two batches; reading needs events:read; tenants stay apart.

import { randomBytes } from 'node:crypto';
import {
  type AgentId,
  closeDatabase,
  configureDatabase,
  type JobQueue,
  newId,
  orgDataKeyStore,
  runMigrations,
  type ShadowBatchId,
  type ShadowRunId,
  schema,
  withTenant,
} from '@weir/db';
import {
  type AgentDetail,
  Forbidden,
  NotFound,
  QUEUE_NAMES,
  SHADOW_COPY,
  signUpSchema,
} from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentActor } from '../agents/access';
import { saveAgentDraft } from '../agents/drafts';
import { createAgent } from '../agents/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import {
  getShadowBatch,
  listShadowBatches,
  processShadowBatch,
  rerunShadowBatch,
  startShadowBatch,
} from './batch';

const { ledgerEntries, shadowBatches, shadowRuns } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const ACTOR_LABEL = 'Morgan West';

/** Records the jobs a service sends instead of queueing them. */
function fakeQueue() {
  const sent: { queue: string; data: Record<string, unknown>; startAfter: unknown }[] = [];
  const queue = {
    send: async (_tx: unknown, name: string, data: Record<string, unknown>, options = {}) => {
      sent.push({
        queue: name,
        data,
        startAfter: (options as { startAfter?: unknown }).startAfter,
      });
      return `job-${sent.length}`;
    },
  } as unknown as JobQueue;
  return { queue, sent };
}

let counter = 0;
async function connected(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ACTOR_LABEL,
      email: `owner${counter}@batch.example`,
      password: 'correct horse battery staple',
      organisationName: `Batch ${counter}`,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  await connectProvider(
    actorOf(result),
    { provider: 'anthropic', apiKey: 'test-key-anthropic-0123456789abcdef', routing: 'eu' },
    { vault, keyTesters: providers.adapters },
  );
  return result;
}

const actorOf = (created: SignUpCreated, role = 'owner'): AgentActor => ({
  tenant: {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: ACTOR_LABEL },
  },
  role,
});

const THREAD = [
  { from: 'guest', text: 'The wifi is down.', at: '2026-12-08T23:28:00.000Z', author: null },
  { from: 'team', text: 'Please restart it.', at: '2026-12-09T00:40:00.000Z', author: 'Priya' },
];

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});
afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

async function agentOf(created: SignUpCreated): Promise<AgentDetail> {
  return createAgent(actorOf(created), created.workspaceId, {
    name: 'Front desk',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
  });
}

describe('shadow batches (D-323)', () => {
  it('starts a batch from a pasted list and skips tickets it cannot read', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const agent = await agentOf(created);
    const { queue, sent } = fakeQueue();
    const batch = await startShadowBatch(
      owner,
      ws,
      { source: 'tickets', agentId: agent.id, tickets: '20000000013\n20000000014, 20000000013' },
      { queue, vault },
    );
    expect(batch).toMatchObject({
      title: '2 tickets',
      status: 'queued',
      agentVersion: 1,
      draft: false,
      summary: { total: 2, done: 0, sameOrBetter: null },
    });
    expect(sent).toEqual([
      {
        queue: QUEUE_NAMES.agentShadowBatch,
        data: { orgId: created.orgId, workspaceId: ws, batchId: batch.id },
        startAfter: undefined,
      },
    ]);
    const [entry] = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'agent.shadow_batch_started')),
    );
    expect(entry?.payload).toEqual({
      batchId: batch.id,
      agentVersion: 1,
      source: 'tickets',
      tickets: 2,
      connectionId: null,
      inboxId: null,
      sourceBatchId: null,
    });

    // No HubSpot connection: each ticket is skipped with the reason, and the batch is done.
    const outcome = await processShadowBatch(sent[0]?.data, { queue, vault });
    expect(outcome).toEqual({ kind: 'done', queued: 0, skipped: 2, waiting: 0 });
    const view = await getShadowBatch(owner, ws, batch.id);
    expect(view.status).toBe('started');
    expect(view.tickets.map((t) => [t.state, t.reason])).toEqual([
      ['skipped', SHADOW_COPY.noConnection],
      ['skipped', SHADOW_COPY.noConnection],
    ]);
    expect(view.summary).toMatchObject({ total: 2, done: 2, skipped: 2 });
  });

  it('runs the same tickets again with the draft, waiting while one is still replaying', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const agent = await agentOf(created);
    const agentId = agent.id as AgentId;
    // A finished batch of two tickets, as the job would have left it.
    const sourceId = newId('shb');
    const runIds: ShadowRunId[] = [newId('shr'), newId('shr')];
    await withTenant(owner.tenant, async (tx) => {
      await tx.insert(shadowBatches).values({
        id: sourceId,
        orgId: created.orgId,
        workspaceId: ws,
        agentId,
        agentVersion: 1,
        source: 'tickets',
        title: '2 tickets',
        status: 'started',
        items: runIds.map((runId, i) => ({
          ref: String(100 + i),
          sourceRunId: null,
          state: 'queued',
          runId,
          reason: null,
        })),
        total: 2,
      });
      for (const [i, id] of runIds.entries()) {
        await tx.insert(shadowRuns).values({
          id,
          orgId: created.orgId,
          workspaceId: ws,
          agentId,
          agentVersion: 1,
          batchId: sourceId,
          threadId: String(900 + i),
          ticketId: String(100 + i),
          title: `Ticket ${i + 1}`,
          thread: THREAD,
          total: 1,
          // The second is still being replayed.
          status: i === 0 ? 'completed' : 'running',
          results: [
            {
              index: 0,
              status: 'done',
              action: 'answered',
              reply: 'Try turning it off and on.',
              call: null,
              blockedReason: null,
              verdict: i === 0 ? 'worse' : 'same',
              why: 'Judged.',
              override: null,
              latencyMs: 3000,
              retrieved: [],
              piiMasked: 0,
              provider: 'anthropic',
              model: 'claude-sonnet-5-5',
              tokensIn: 10,
              tokensOut: 10,
              costMicroPence: 500,
              costUnknown: false,
              reason: null,
            },
          ],
          costMicroPence: 500,
        });
      }
    });
    await saveAgentDraft(owner, ws, agent.id, {
      name: agent.name,
      purpose: agent.purpose,
      provider: agent.provider,
      model: agent.model,
      systemPrompt: 'Be brief.',
      temperature: agent.temperature,
      maxTokens: agent.maxTokens,
      dailyBudgetPence: agent.dailyBudgetPence,
      expectedDraftUpdatedAt: null,
    });

    const { queue, sent } = fakeQueue();
    await expect(
      rerunShadowBatch(actorOf(created, 'viewer'), ws, sourceId, { draft: true }, { queue }),
    ).rejects.toBeInstanceOf(Forbidden);
    const again = await rerunShadowBatch(owner, ws, sourceId, { draft: true }, { queue });
    expect(again).toMatchObject({ source: 'batch', draft: true, agentVersion: 1 });
    expect(again.compare).toMatchObject({
      id: sourceId,
      summary: { tally: { worse: 1, same: 1 } },
    });

    const first = await processShadowBatch(sent[0]?.data, { queue, vault });
    expect(first).toEqual({ kind: 'done', queued: 1, skipped: 0, waiting: 1 });
    // The busy ticket waits: the job sends itself again a few minutes later.
    expect(sent[sent.length - 1]).toMatchObject({ queue: QUEUE_NAMES.agentShadowBatch });
    expect(sent[sent.length - 1]?.startAfter).toBeInstanceOf(Date);

    await withTenant(owner.tenant, (tx) =>
      tx
        .update(shadowRuns)
        .set({ status: 'completed' })
        .where(eq(shadowRuns.id, runIds[1] as ShadowRunId)),
    );
    const second = await processShadowBatch(sent[0]?.data, { queue, vault });
    expect(second).toEqual({ kind: 'done', queued: 2, skipped: 0, waiting: 0 });

    const runs = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ batchId: shadowRuns.batchId, draft: shadowRuns.draftSnapshot })
        .from(shadowRuns)
        .where(eq(shadowRuns.batchId, again.id as ShadowBatchId)),
    );
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run.draft).toMatchObject({ kind: 'llm', systemPrompt: 'Be brief.' });
    }
    const view = await getShadowBatch(actorOf(created, 'viewer'), ws, again.id);
    expect(view.status).toBe('started');
    expect(view.tickets.every((t) => t.state === 'queued' && t.run?.status === 'queued')).toBe(
      true,
    );
    expect((await listShadowBatches(owner, ws, agent.id)).map((b) => b.id)).toEqual([
      again.id,
      sourceId,
    ]);
  });

  it('keeps batches inside their tenant', async () => {
    const a = await connected();
    const b = await connected();
    const agent = await agentOf(a);
    const { queue } = fakeQueue();
    const batch = await startShadowBatch(
      actorOf(a),
      a.workspaceId,
      { source: 'tickets', agentId: agent.id, tickets: '1' },
      { queue, vault },
    );
    await expect(getShadowBatch(actorOf(b), b.workspaceId, batch.id)).rejects.toBeInstanceOf(
      NotFound,
    );
    await expect(listShadowBatches(actorOf(b), b.workspaceId, agent.id)).rejects.toBeInstanceOf(
      NotFound,
    );
  });
});
