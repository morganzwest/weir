// Console E2E fixture (T3.10, apps/console/e2e/playground.spec.ts): the prototype's Arvel contracts,
// agents (Guest Experience subscribes to guest.message.received), knowledge sources and flows in a
// fresh workspace, through the same services as the seed. Waits until the engine has indexed the
// knowledge (fake embedder), so the agent's first turn retrieves chunks.
//
// `node --import tsx scripts/e2e-playground.ts <orgId> <workspaceId> <userId>`; prints the Guest
// Experience agent's ID. Needs DATABASE_URL and the engine running. Test-only.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  closeDatabase,
  knowledgeSources,
  type OrgId,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { and, eq } from 'drizzle-orm';
import { seedSampleAgents } from '../src/agents/sample-agents';
import { seedSampleContracts } from '../src/contracts/sample-contracts';
import type { FlowActor } from '../src/flows/access';
import { newSampleFlowRefs } from '../src/flows/sample-flows';
import { seedSampleFlows } from '../src/flows/seed';
import { seedSampleKnowledge } from '../src/knowledge/sample-sources';
import { connectProvider, type ProviderKeyTesters } from '../src/providers/manage';
import { secretsVaultFromEnv } from '../src/providers/vault';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const KNOWLEDGE_FIXTURES = join(root, 'packages', 'knowledge', 'fixtures');
const INDEX_TIMEOUT_MS = 90_000;

const [orgId, workspaceId, userId] = process.argv.slice(2) as [OrgId, WorkspaceId, UserId];
if (!orgId || !workspaceId || !userId) {
  process.stderr.write('usage: e2e-playground.ts <orgId> <workspaceId> <userId>\n');
  process.exit(1);
}

const tenant: TenantCtx = {
  orgId,
  workspaceIds: [workspaceId],
  userId,
  actor: { kind: 'user', id: userId, label: 'Morgan West' },
};
const actor: FlowActor = { tenant, role: 'owner' };

try {
  // D-126: the sample agents' providers are connected with fake keys (the fake adapters accept
  // any key), so the flows that use those agents pass publish validation (D-120) and go live.
  const accept = { testKey: async () => {} };
  const keyTesters: ProviderKeyTesters = {
    anthropic: accept,
    openai: accept,
    google: accept,
    mistral: accept,
    azure: accept,
  };
  const vault = secretsVaultFromEnv(process.env);
  for (const provider of ['anthropic', 'openai', 'google'] as const) {
    await connectProvider(
      actor,
      { provider, apiKey: `sk-weir-fake-${provider}-e2e-key` },
      { vault, keyTesters },
    );
  }
  const contracts = await seedSampleContracts(actor, workspaceId, 'arvel');
  const agents = await seedSampleAgents(actor, workspaceId, 'arvel', contracts);
  const knowledge = await seedSampleKnowledge(
    actor,
    workspaceId,
    'arvel',
    (path) => new Uint8Array(readFileSync(join(KNOWLEDGE_FIXTURES, path))),
    agents,
  );
  const placeholders = newSampleFlowRefs();
  const contractId = (key: string) => contracts.find((c) => c.key === key)?.contractId;
  const knowledgeId = (key: string) => knowledge.find((k) => k.key === key)?.sourceId;
  await seedSampleFlows(actor, workspaceId, 'arvel', {
    ...placeholders,
    agents: {
      ...placeholders.agents,
      ...Object.fromEntries(agents.map((a) => [a.key, a.agentId])),
    },
    knowledge: {
      ...placeholders.knowledge,
      sla: knowledgeId('sla') ?? placeholders.knowledge.sla,
      handbook: knowledgeId('handbook') ?? placeholders.knowledge.handbook,
      checkin: knowledgeId('checkin') ?? placeholders.knowledge.checkin,
    },
    contracts: {
      ...placeholders.contracts,
      checkin: contractId('checkin') ?? placeholders.contracts.checkin,
      issue: contractId('issue') ?? placeholders.contracts.issue,
      refund: contractId('refund') ?? placeholders.contracts.refund,
    },
  });

  // The engine's knowledge.ingest worker indexes the sources with the fake embedder.
  const deadline = Date.now() + INDEX_TIMEOUT_MS;
  for (;;) {
    const indexing = await withTenant(tenant, (tx) =>
      tx
        .select({ id: knowledgeSources.id })
        .from(knowledgeSources)
        .where(
          and(
            eq(knowledgeSources.workspaceId, workspaceId),
            eq(knowledgeSources.status, 'indexing'),
          ),
        ),
    );
    if (indexing.length === 0) break;
    if (Date.now() > deadline) throw new Error('the knowledge sources were not indexed in time');
    await new Promise((done) => setTimeout(done, 500));
  }

  const guest = agents.find((a) => a.key === 'guest');
  if (!guest) throw new Error('the Guest Experience agent was not seeded');
  process.stdout.write(`${guest.agentId}\n`);
} finally {
  await closeDatabase();
}
