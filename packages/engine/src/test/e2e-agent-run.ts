// Console E2E fixture (T3.9, apps/console/e2e/run-reasoning.spec.ts): the prototype agents and the NQG
// check-in policy (indexed with the fake embedder and granted to Operations Policy) in the given
// workspace, a published early check-in flow whose agent step decides through the real agent step
// handler (the scripted fake model answers approve_with_fee with a reason and a reply), and the
// condition that branches on that decision. The run completes through the real gateway, router
// and advancer, so the Run page shows the Agent reasoning tab from what the engine stored.
//
// `node --import tsx src/test/e2e-agent-run.ts <orgId> <workspaceId> <userId>`; prints the run ID.
// Needs DATABASE_URL. Test-only: never part of the engine build.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AgentActor,
  type ContractActor,
  seedSampleAgents,
  seedSampleContracts,
} from '@weir/core';
import {
  agentKnowledge,
  closeDatabase,
  knowledgeDocuments,
  knowledgeSources,
  listPricedModels,
  newId,
  type OrgId,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { adapterEmbedder, ingestDocument, readDocument } from '@weir/knowledge';
import { fakeModelAdapter, priceBookFrom } from '@weir/providers';
import { createFakeClock, jsonReply, scriptedProviders } from '@weir/testing';
import { storedAgentStepSetup } from '../agent/step-setup';
import { createAgentStepHandler } from '../handlers/agent';
import { conditionHandler } from '../handlers/condition';
import { createKnowledgeRetriever } from '../knowledge-retrieval';
import type { HandlerRegistry } from '../types';
import { drain, FakeQueue, linearFlow, publishFlow, runOf, type Tenant, trigger } from './harness';

const [orgId, ws, userId] = process.argv.slice(2) as [OrgId, WorkspaceId, UserId];
if (!orgId || !ws || !userId) {
  process.stderr.write('usage: e2e-agent-run.ts <orgId> <workspaceId> <userId>\n');
  process.exit(1);
}

const tenant: Tenant = {
  orgId,
  userId,
  ws,
  ctx: { orgId, workspaceIds: [ws], userId, actor: { kind: 'human', id: userId, label: 'E2E' } },
};
const FIXTURE = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'knowledge',
  'fixtures',
  'nqg',
  'Check-in policy.md',
);

const clock = createFakeClock(Date.now() - 10_000);
const signal = new AbortController().signal;

try {
  const actor = { tenant: tenant.ctx, role: 'owner' } as AgentActor & ContractActor;
  const contracts = await seedSampleContracts(actor, ws, 'arvel');
  const agents = await seedSampleAgents(actor, ws, 'arvel', contracts);
  const ops = agents.find((a) => a.key === 'ops');
  if (!ops) throw new Error('Operations Policy was not seeded.');

  const bytes = new Uint8Array(readFileSync(FIXTURE));
  const sourceId = newId('ks');
  const documentId = newId('kdoc');
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(knowledgeSources)
      .values({ id: sourceId, orgId, workspaceId: ws, name: 'Check-in policy', docCount: 1 });
    await tx.insert(knowledgeDocuments).values({
      id: documentId,
      orgId,
      workspaceId: ws,
      sourceId,
      externalId: 'Check-in policy.md',
      title: 'Check-in policy',
      checksum: createHash('sha256').update(bytes).digest('hex'),
      mediaType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      content: bytes,
    });
    await tx
      .insert(agentKnowledge)
      .values({ agentId: ops.agentId as never, sourceId, orgId, workspaceId: ws });
  });
  const embedder = adapterEmbedder(fakeModelAdapter('openai'), {
    provider: 'openai',
    model: 'text-embedding-3-small',
    dimensions: 1536,
    automatic: true,
  });
  const indexed = await ingestDocument(
    { sourceId, documentId, generation: 1 },
    { readDocument, embedderFor: async () => embedder, now: () => clock.now().toISOString() },
    { lastAttempt: false, signal },
  );
  if (indexed.kind !== 'indexed') throw new Error(`Indexing failed: ${indexed.kind}`);

  const definition = linearFlow(
    [
      {
        id: 'decide',
        name: 'Apply early check-in policy',
        type: 'agent',
        cfg: {
          agentId: ops.agentId,
          instruction:
            'Decide the early check-in request using the policy. Return approve_free, approve_with_fee or needs_review with the clause.',
          decisions: ['approve_free', 'approve_with_fee', 'needs_review'],
        },
      },
      {
        id: 'branch',
        name: 'Approved free?',
        type: 'condition',
        cfg: { stepNodeId: 'decide', field: 'decision', op: 'eq', value: 'approve_free' },
      },
      { id: 'fee', name: 'Add early arrival fee' },
      { id: 'free', name: 'Confirm free arrival' },
    ],
    { retries: 0 },
    [
      { from: 'trigger', to: 'decide', port: 'out' },
      { from: 'decide', to: 'branch', port: 'out' },
      { from: 'branch', to: 'free', port: 'true' },
      { from: 'branch', to: 'fee', port: 'false' },
    ],
  );

  const providers = scriptedProviders(
    [
      jsonReply(
        {
          decision: 'approve_with_fee',
          reason:
            'Requested 11:00, before 12:00. Check-in policy sets a £25 fee for 08:00 to 12:00 arrivals, subject to readiness [1].',
          text: 'We can welcome you early at 11:00. Arrivals before 12:00 carry a £25 fee.',
        },
        { in: 2140, out: 186 },
      ),
    ],
    { prices: priceBookFrom(await listPricedModels()) },
  );
  const queue = new FakeQueue(clock);
  const handlers: HandlerRegistry = {
    condition: conditionHandler,
    code: {
      run: async (node) => {
        clock.advance(300);
        return { kind: 'completed', output: { done: node.id } };
      },
    },
    agent: createAgentStepHandler({
      load: storedAgentStepSetup(),
      keys: { resolve: async () => null },
      adapters: (provider) => providers.adapters[provider],
      fakeProviders: true,
      retriever: createKnowledgeRetriever({
        keys: { resolve: async () => null },
        adapters: (provider) => fakeModelAdapter(provider),
        fakeProviders: true,
      }),
    }),
  };

  await publishFlow(tenant, definition, { name: 'Early check-in' });
  const [runId] = await trigger(tenant, clock, queue, {
    reservationId: 'AA-24811',
    guestName: 'Amelia Hart',
    requestedTime: '11:00',
    message: 'Can I check in early at 11:00?',
  });
  if (!runId) throw new Error('The trigger event started no run.');
  await drain(queue, clock, { clock, random: () => 0.5, handlers, queue }, { untilIdle: true });
  const run = await runOf(tenant, runId);
  if (run.status !== 'completed') throw new Error(`Expected a completed run, got ${run.status}.`);
  process.stdout.write(`${runId}\n`);
} finally {
  await closeDatabase();
}
