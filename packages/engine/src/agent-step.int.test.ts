// Agent steps end to end (BUILD_PLAN T3.9, SPEC FR-44, FR-45, FR-48, §6.4, D-25, D-26, D-125)
// against the real infra/postgres image: a published flow whose agent step decides an early
// check-in from the indexed NQG check-in policy, and a condition that branches on the decision.
// The scripted fake model answers; the real gateway, router, advancer and ledger do the rest.
// Covered: branching, usage and cost on the step and the run, spend today, the `agent.decision`
// ledger entry, an invalid answer as a failed attempt, the run token budget, a paused agent and
// the fallback model.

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
  agentKnowledge,
  agentSpendToday,
  agents,
  agentVersions,
  closeDatabase,
  configureDatabase,
  knowledgeDocuments,
  knowledgeSources,
  listPricedModels,
  newId,
  orgSettings,
  type RunId,
  runMigrations,
  schema,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { adapterEmbedder, ingestDocument, readDocument } from '@weir/knowledge';
import { type CompletionRequest, fakeModelAdapter, priceBookFrom } from '@weir/providers';
import { type StepAgent, signUpSchema } from '@weir/schemas';
import {
  createFakeClock,
  failingReply,
  jsonReply,
  scriptedProviders,
  startPostgres,
  type TestPostgres,
  textReply,
} from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_STEP_OUTPUT_COPY } from './agent/step-output';
import { storedAgentStepSetup } from './agent/step-setup';
import { createAgentStepHandler } from './handlers/agent';
import { conditionHandler } from './handlers/condition';
import { createKnowledgeRetriever } from './knowledge-retrieval';
import {
  drain,
  FakeQueue,
  ledgerOf,
  linearFlow,
  type NodeSpec,
  publishFlow,
  runOf,
  scriptedHandlers,
  stepsOf,
  type Tenant,
  trigger,
} from './test/harness';
import type { EngineDeps, StepOutcome } from './types';

const { policies } = schema;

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
const DECISIONS = ['approve_free', 'approve_with_fee', 'needs_review'];

interface World extends Tenant {
  agentId: AgentId;
  chunkIds: string[];
}

let counter = 0;
async function world(): Promise<World> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@steps.example`,
      password: 'correct horse battery staple',
      organisationName: `Arvel steps ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  const ctx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  } as const;
  const tenant = { ...ctx, workspaceIds: [...ctx.workspaceIds], actor: { ...ctx.actor } };
  const actor = { tenant, role: 'owner' } as AgentActor & ContractActor;
  const contracts = await seedSampleContracts(actor, created.workspaceId, 'arvel');
  const seeded = await seedSampleAgents(actor, created.workspaceId, 'arvel', contracts);
  const ops = seeded.find((a) => a.key === 'ops');
  if (!ops) throw new Error('Operations Policy was not seeded');
  const w: World = {
    orgId: created.orgId,
    userId: created.userId as UserId,
    ws: created.workspaceId as WorkspaceId,
    ctx: tenant,
    agentId: ops.agentId as AgentId,
    chunkIds: [],
  };
  w.chunkIds = await grantCheckInPolicy(w);
  return w;
}

/** Indexes the NQG check-in policy and grants it to the agent (D-121, D-122). */
async function grantCheckInPolicy(w: World): Promise<string[]> {
  const bytes = new Uint8Array(readFileSync(FIXTURE));
  const sourceId = newId('ks');
  const documentId = newId('kdoc');
  await withTenant(w.ctx, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id: sourceId,
      orgId: w.orgId,
      workspaceId: w.ws,
      name: 'Check-in policy',
      docCount: 1,
    });
    await tx.insert(knowledgeDocuments).values({
      id: documentId,
      orgId: w.orgId,
      workspaceId: w.ws,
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
      orgId: w.orgId,
      workspaceId: w.ws,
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
  const rows = await withTenant(w.ctx, (tx) =>
    tx
      .select({ id: schema.knowledgeChunks.id })
      .from(schema.knowledgeChunks)
      .where(eq(schema.knowledgeChunks.sourceId, sourceId)),
  );
  return rows.map((r) => r.id);
}

/** trigger -> decide (agent) -> "Approved free?" (condition) -> true: free, false: review. */
function decisionFlow(w: World, options: { retries?: number; second?: boolean } = {}) {
  const nodes: NodeSpec[] = [
    {
      id: 'decide',
      name: 'Apply early check-in policy',
      type: 'agent',
      cfg: {
        agentId: w.agentId,
        instruction: 'Decide the early check-in request using the policy.',
        decisions: DECISIONS,
        ...(options.retries !== undefined ? { retries: options.retries } : {}),
      },
    },
    {
      id: 'branch',
      name: 'Approved free?',
      type: 'condition',
      cfg: { stepNodeId: 'decide', field: 'decision', op: 'eq', value: 'approve_free' },
    },
    { id: 'free', name: 'Confirm free arrival' },
    { id: 'review', name: 'Ask duty manager' },
  ];
  const edges = [
    { from: 'trigger', to: 'decide', port: 'out' },
    { from: 'decide', to: 'branch', port: 'out' },
    { from: 'branch', to: 'free', port: 'true' },
    { from: 'branch', to: 'review', port: 'false' },
  ];
  if (options.second) {
    nodes.push({
      id: 'again',
      name: 'Second opinion',
      type: 'agent',
      cfg: {
        agentId: w.agentId,
        instruction: 'Check the decision again.',
        decisions: DECISIONS,
      },
    });
    edges.splice(
      1,
      1,
      { from: 'decide', to: 'again', port: 'out' },
      { from: 'again', to: 'branch', port: 'out' },
    );
  }
  return linearFlow(nodes, { retries: 0 }, edges);
}

const keys = {
  resolve: async (_org: unknown, provider: string) => ({
    provider,
    apiKey: `test-key-${provider}`,
    routing: 'eu',
    endpoint: null,
  }),
} as never;

function engine(providers: ReturnType<typeof scriptedProviders>, queue: FakeQueue) {
  const requests: CompletionRequest[] = [];
  const code = scriptedHandlers();
  const deps: EngineDeps = {
    clock,
    random: () => 0.5,
    queue,
    handlers: {
      ...code.registry,
      condition: conditionHandler,
      agent: createAgentStepHandler({
        load: storedAgentStepSetup(),
        keys,
        adapters: (provider) => {
          const adapter = providers.adapters[provider];
          return {
            ...adapter,
            complete: (request) => {
              requests.push(request);
              return adapter.complete(request);
            },
          };
        },
        fakeProviders: false,
        prices: async () => priceBookFrom(await listPricedModels()),
        retriever: createKnowledgeRetriever({
          keys: { resolve: async () => null },
          adapters: (provider) => fakeModelAdapter(provider),
          fakeProviders: true,
        }),
      }),
    },
  };
  return { deps, requests, code };
}

async function runFlow(
  w: World,
  script: Parameters<typeof scriptedProviders>[0],
  options: {
    retries?: number;
    second?: boolean;
    /** Rewrites the agent step's outcome (to make it one the advancer refuses). */
    rewrite?: (outcome: StepOutcome) => StepOutcome;
  } = {},
) {
  await publishFlow(w, decisionFlow(w, options), { name: 'Early check-in' });
  const queue = new FakeQueue(clock);
  const providers = scriptedProviders(script, {
    prices: priceBookFrom(await listPricedModels()),
  });
  const e = engine(providers, queue);
  const agentEntry = e.deps.handlers?.agent;
  if (options.rewrite && agentEntry) {
    const rewrite = options.rewrite;
    e.deps.handlers = {
      ...e.deps.handlers,
      agent: { ...agentEntry, run: async (...args) => rewrite(await agentEntry.run(...args)) },
    };
  }
  const [runId] = await trigger(w, clock, queue, {
    reservationId: 'AA-24811',
    guestName: GUEST,
    requestedTime: '11:00',
    message: 'Can I check in early at 11:00?',
  });
  if (!runId) throw new Error('no run');
  await drain(queue, clock, e.deps, { untilIdle: true });
  const steps = await stepsOf(w, runId);
  const step = (nodeId: string) => steps.find((s) => s.nodeId === nodeId);
  return { runId: runId as RunId, run: await runOf(w, runId), steps, step, providers, ...e };
}

describe('agent step (T3.9)', () => {
  it('branches on the agent decision through a condition', async () => {
    const w = await world();
    const free = await runFlow(w, [
      jsonReply(
        { decision: 'approve_free', reason: 'Housekeeping reports the apartment ready [1].' },
        { in: 2000, out: 200 },
      ),
    ]);
    expect(free.run.status).toBe('completed');
    expect(free.steps.map((s) => s.nodeId)).toEqual(['decide', 'branch', 'free']);
    expect(free.step('branch')?.port).toBe('true');

    const review = await runFlow(w, [
      jsonReply(
        { decision: 'needs_review', reason: 'Readiness is not confirmed; §2.4 needs review.' },
        { in: 2000, out: 200 },
      ),
    ]);
    expect(review.run.status).toBe('completed');
    expect(review.steps.map((s) => s.nodeId)).toEqual(['decide', 'branch', 'review']);
    expect(review.step('branch')?.port).toBe('false');
    expect(review.step('decide')?.output).toEqual({
      decision: 'needs_review',
      reason: 'Readiness is not confirmed; §2.4 needs review.',
    });
  });

  it('stores reasoning, retrieved chunks, usage and cost on the step and the run', async () => {
    const w = await world();
    const r = await runFlow(w, [
      jsonReply(
        {
          decision: 'approve_with_fee',
          reason: '[guestName] asked for 11:00; §2.2 sets a fee [1].',
        },
        { in: 2000, out: 200 },
      ),
    ]);
    const decide = r.step('decide');
    const agent = decide?.agent as StepAgent;
    // gemini-2.5-pro at £0.001 in and £0.008 out per 1,000 tokens: 0.36p.
    expect(agent).toMatchObject({
      agentId: w.agentId,
      provider: 'google',
      model: 'gemini-2.5-pro',
      temperature: 0,
      tokensIn: 2000,
      tokensOut: 200,
      costMicroPence: 360_000,
      calls: 1,
    });
    // D-261: the step records the agent version it ran with, the newest.
    const versions = await withTenant(w.ctx, (tx) =>
      tx
        .select({ version: agentVersions.version })
        .from(agentVersions)
        .where(eq(agentVersions.agentId, w.agentId)),
    );
    expect(versions.length).toBeGreaterThan(0);
    expect(agent.agentVersion).toBe(Math.max(...versions.map((v) => v.version)));
    expect(agent.retrievedChunkIds.length).toBeGreaterThan(0);
    expect(agent.retrievedChunkIds.every((id) => w.chunkIds.includes(id))).toBe(true);
    expect(agent.retrieved?.[0]).toMatchObject({ title: expect.any(String) });
    // The reason is unmasked inside the tenant (FR-45); the provider never saw the name.
    expect((decide?.output as { reason?: string } | undefined)?.reason).toContain(GUEST);
    const sent = JSON.stringify(r.requests);
    expect(sent).not.toContain('Amelia');
    expect(sent).toContain('[guestName]');
    expect(r.requests[0]?.responseSchema).toMatchObject({
      properties: { decision: { enum: DECISIONS } },
    });
    expect(r.run.tokens).toBe(2200);
    expect(r.run.costMicroPence).toBe(360_000);

    const spend = await withTenant(w.ctx, (tx) =>
      agentSpendToday(tx, {
        orgId: w.orgId,
        workspaceId: w.ws,
        agentIds: [w.agentId],
        now: clock.now(),
      }),
    );
    expect(spend.get(w.agentId)).toMatchObject({ spentMicroPence: 360_000, steps: 1 });

    const ledger = await ledgerOf(w, r.runId);
    const decision = ledger.find((l) => l.type === 'agent.decision');
    expect(decision).toMatchObject({
      summary: 'Operations Policy decided approve_with_fee in Apply early check-in policy',
      actor: { kind: 'agent', id: w.agentId, label: 'Operations Policy' },
      subject: { kind: 'step', id: decide?.id },
      payload: { decision: 'approve_with_fee', model: 'gemini-2.5-pro', tokensIn: 2000 },
    });
    expect(
      ledger.filter((l) => l.type === 'step.completed').map((l) => l.subject.id),
    ).not.toContain(decide?.id);
    // D-95: the agent's words stay out of the ledger.
    expect(JSON.stringify(ledger)).not.toContain('asked for 11:00');
    expect(JSON.stringify(ledger)).not.toContain('Amelia');
  });

  it('counts an invalid answer as a failed attempt, retries and sums the usage', async () => {
    const w = await world();
    const r = await runFlow(
      w,
      [
        textReply('I would approve it.', { in: 1000, out: 10 }),
        jsonReply({ decision: 'approve_free', reason: 'Ready [1].' }, { in: 1000, out: 50 }),
      ],
      { retries: 2 },
    );
    expect(r.run.status).toBe('completed');
    const decide = r.step('decide');
    expect(decide?.attempt).toBe(2);
    expect(decide?.logs.map((l) => l.msg)).toContain(
      `Attempt 1 failed: ${AGENT_STEP_OUTPUT_COPY.notJson}`,
    );
    expect(decide?.agent).toMatchObject({ tokensIn: 2000, tokensOut: 60, calls: 2 });
    expect(r.run.tokens).toBe(2060);
    const types = (await ledgerOf(w, r.runId)).map((l) => l.type);
    expect(types).toContain('step.retry');
    expect(types).toContain('agent.decision');
  });

  it('fails the run when the answers stay invalid, keeping what they cost', async () => {
    const w = await world();
    const r = await runFlow(w, [jsonReply({ decision: 'upgrade', reason: 'Nice guest.' })], {
      retries: 0,
    });
    expect(r.run.status).toBe('failed');
    expect(r.run.error).toBe(
      `Apply early check-in policy: ${AGENT_STEP_OUTPUT_COPY.decision(DECISIONS)}`,
    );
    expect(r.step('decide')).toMatchObject({ status: 'failed', output: null });
    expect(r.step('decide')?.agent).toMatchObject({ tokensIn: 120, tokensOut: 40 });
    expect(r.run.tokens).toBe(160);
  });

  it('keeps the usage when the advancer refuses a completed agent answer (review finding)', async () => {
    const w = await world();
    const r = await runFlow(w, [jsonReply({ decision: 'approve_free', reason: 'Ready [1].' })], {
      retries: 0,
      rewrite: (outcome) =>
        outcome.kind === 'completed' ? { ...outcome, port: 'true' as const } : outcome,
    });
    expect(r.run.status).toBe('failed');
    expect(r.step('decide')).toMatchObject({ status: 'failed', output: null });
    expect(r.step('decide')?.agent).toMatchObject({ tokensIn: 120, tokensOut: 40, calls: 1 });
    expect(r.run.tokens).toBe(160);
  });

  it('refuses a new agent attempt once the run used its token budget (D-26)', async () => {
    const w = await world();
    await withTenant(w.ctx, (tx) =>
      tx.update(policies).set({ runTokenBudget: 1000 }).where(eq(policies.workspaceId, w.ws)),
    );
    const r = await runFlow(
      w,
      [
        jsonReply({ decision: 'approve_free', reason: 'Ready.' }, { in: 1400, out: 100 }),
        jsonReply({ decision: 'approve_free', reason: 'Ready.' }),
      ],
      { second: true, retries: 2 },
    );
    expect(r.run.status).toBe('failed');
    expect(r.run.error).toBe('Second opinion: Run token budget of 1,000 tokens reached');
    expect(r.step('again')).toMatchObject({ status: 'failed', attempt: 1 });
    expect(r.providers.calls.filter((c) => c.kind === 'complete')).toHaveLength(1);
  });

  it('retries while the agent is paused and fails when retries run out (D-25)', async () => {
    const w = await world();
    await withTenant(w.ctx, (tx) =>
      tx.update(agents).set({ status: 'paused' }).where(eq(agents.id, w.agentId)),
    );
    const r = await runFlow(w, [], { retries: 1 });
    expect(r.run.status).toBe('failed');
    expect(r.run.error).toBe('Apply early check-in policy: Agent Operations Policy is paused');
    expect(r.step('decide')?.attempt).toBe(2);
    expect(r.providers.calls).toHaveLength(0);
  });

  it('answers with the fallback model on the last attempt and writes agent.fallback (FR-48)', async () => {
    const w = await world();
    await withTenant(w.ctx, (tx) =>
      tx
        .insert(orgSettings)
        .values({
          orgId: w.orgId,
          fallbackProvider: 'anthropic',
          fallbackModel: 'claude-sonnet-5-5',
        })
        .onConflictDoUpdate({
          target: orgSettings.orgId,
          set: { fallbackProvider: 'anthropic', fallbackModel: 'claude-sonnet-5-5' },
        }),
    );
    const r = await runFlow(
      w,
      [
        failingReply('google', 'overloaded'),
        failingReply('google', 'overloaded'),
        jsonReply({ decision: 'needs_review', reason: 'Not ready yet.' }),
      ],
      { retries: 1 },
    );
    expect([r.run.status, r.run.error]).toEqual(['completed', null]);
    expect(r.step('decide')?.agent).toMatchObject({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      fallbackFrom: { provider: 'google', model: 'gemini-2.5-pro' },
    });
    const ledger = await ledgerOf(w, r.runId);
    expect(ledger.map((l) => l.type)).toEqual(
      expect.arrayContaining(['step.retry', 'agent.fallback', 'agent.decision']),
    );
    expect(ledger.find((l) => l.type === 'agent.fallback')?.payload).toMatchObject({
      fromProvider: 'google',
      fromModel: 'gemini-2.5-pro',
      toProvider: 'anthropic',
      toModel: 'claude-sonnet-5-5',
      stepId: r.step('decide')?.id,
    });
  });
});
