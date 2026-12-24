// The prototype's knowledge sources (agents-pages §7, sim-engine §8.6, D-121, D-136) for the
// reference tenant: the documents in packages/knowledge/fixtures/{nqg,ndk,ngn}, added through the
// service so the engine indexes them, then granted to the sample agents as the prototype has them.
// Plug-ins wait for D-23 (v1.1), so "Maintenance SLA and contractors" (SharePoint) and the
// "Supplier directory" (Supabase) are uploads here. Arvel's "Reservations (live lookup)" is the
// D-22 live PMS source, which only the seed creates. Safe to run again: existing names are kept.

import {
  type AgentId,
  type KnowledgeSourceId,
  knowledgeSources,
  newId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { setAgentAccess } from '../agents/manage';
import { getAgent } from '../agents/query';
import type { SeededAgent } from '../agents/sample-agents';
import type { SampleWorkspace } from '../flows/sample-flows';
import type { KnowledgeActor } from './access';
import { addKnowledgeSource, type KnowledgeDeps } from './manage';

type SampleKnowledgeKey =
  | 'handbook'
  | 'checkin'
  | 'rules'
  | 'refund'
  | 'sla'
  | 'pms'
  | 'dk'
  | 'ngn';

interface SampleKnowledgeSource {
  /** The prototype's ID without `ks_`. */
  key: SampleKnowledgeKey;
  name: string;
  /** Fixture paths relative to packages/knowledge/fixtures; the document takes the file name. */
  files: readonly string[];
  /** Sample agents that read it (agents-pages §7). */
  agents: readonly SeededAgent['key'][];
}

/** The D-22 live source: a read-only PMS lookup keyed by the event's reservation. */
interface SampleLiveSource {
  key: SampleKnowledgeKey;
  name: string;
  plugin: string;
  config: { connector: string; object: string; key: string };
  agents: readonly SeededAgent['key'][];
}

const fixture = (dir: string) => (name: string) => `${dir}/${name}`;
const nqg = fixture('nqg');

/** Arvel Apartments' sources (agents-pages §7). */
const ARVEL_KNOWLEDGE: readonly SampleKnowledgeSource[] = [
  {
    key: 'handbook',
    name: 'Arvel guest handbook',
    files: [nqg('Arvel guest handbook.md'), nqg('Getting around.html')],
    agents: ['guest'],
  },
  {
    key: 'checkin',
    name: 'Check-in and check-out policy',
    files: [nqg('Check-in policy.md'), nqg('Check-out policy.md')],
    agents: ['guest', 'ops'],
  },
  { key: 'rules', name: 'House rules', files: [nqg('House rules.pdf')], agents: ['guest'] },
  {
    key: 'refund',
    name: 'Cancellation and refund policy',
    files: [nqg('Cancellation and refund policy.docx')],
    agents: ['guest', 'rev'],
  },
  {
    key: 'sla',
    name: 'Maintenance SLA and contractors',
    files: [nqg('Maintenance SLA and contractors.txt')],
    agents: ['maint'],
  },
];

/**
 * The prototype's `ks_pms` (sim-engine §8.6): not granted to any agent there, so not here either;
 * granting it in Agents > Knowledge adds the guest's reservation to each turn (D-22).
 */
const ARVEL_LIVE: readonly SampleLiveSource[] = [
  {
    key: 'pms',
    name: 'Reservations (live lookup)',
    plugin: 'PMS connector',
    config: { connector: 'pms', object: 'reservation', key: '{{ event.data.reservationId }}' },
    agents: [],
  },
];

/** Every workspace's uploaded sources and live sources. */
const SAMPLE_KNOWLEDGE: Readonly<
  Record<
    SampleWorkspace,
    { uploads: readonly SampleKnowledgeSource[]; live: readonly SampleLiveSource[] }
  >
> = {
  arvel: { uploads: ARVEL_KNOWLEDGE, live: ARVEL_LIVE },
  ndk: {
    uploads: [
      {
        key: 'dk',
        name: 'Nordly Apartments handbook (DA/EN)',
        files: ['ndk/Nordly Apartments handbook.md'],
        agents: ['dk', 'report'],
      },
    ],
    live: [],
  },
  ngn: {
    uploads: [
      {
        key: 'ngn',
        name: 'Supplier directory',
        files: ['ngn/Supplier directory.md'],
        agents: ['source'],
      },
    ],
    live: [],
  },
};

/** The file name of a fixture path (`nqg/House rules.pdf` -> `House rules.pdf`). */
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export interface SeededKnowledgeSource {
  key: SampleKnowledgeKey;
  sourceId: KnowledgeSourceId;
  created: boolean;
}

/** A source of the workspace with this name that is not removed. */
async function findSource(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  name: string,
): Promise<KnowledgeSourceId | null> {
  const [found] = await withTenant(actor.tenant, (tx) =>
    tx
      .select({ id: knowledgeSources.id })
      .from(knowledgeSources)
      .where(
        and(
          eq(knowledgeSources.workspaceId, workspaceId),
          sql`lower(${knowledgeSources.name}) = lower(${name})`,
          isNull(knowledgeSources.deletedAt),
        ),
      ),
  );
  return found?.id ?? null;
}

/**
 * Creates a D-22 live source (seed only in v1: the console cannot add one). Live sources hold no
 * documents, so the row is `connected` at once; the ledger records `knowledge.added`.
 */
async function addLiveSource(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  sample: SampleLiveSource,
): Promise<KnowledgeSourceId> {
  const id = newId('ks');
  const { tenant } = actor;
  await withTenant(tenant, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id,
      orgId: tenant.orgId,
      workspaceId,
      name: sample.name,
      kind: 'live',
      plugin: sample.plugin,
      config: sample.config,
      status: 'connected',
      progress: 100,
      createdBy: tenant.userId ?? null,
    });
    await append(tx, tenant, {
      workspaceId,
      type: 'knowledge.added',
      actor: tenant.actor,
      subject: { kind: 'knowledge', id },
      summary: `${sample.name} added: live ${sample.config.object} lookup`,
      payload: { kind: 'live', plugin: sample.plugin, config: sample.config, via: 'seed' },
    });
  });
  return id;
}

/**
 * Adds the sample sources of `workspace` that do not exist yet (reading each fixture with
 * `readFile`, given a path relative to packages/knowledge/fixtures) and grants every sample
 * source to its agents.
 */
export async function seedSampleKnowledge(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  workspace: SampleWorkspace,
  readFile: (fixturePath: string) => Uint8Array,
  agents: readonly SeededAgent[],
  deps: KnowledgeDeps = {},
): Promise<SeededKnowledgeSource[]> {
  if (!actor.tenant.workspaceIds.includes(workspaceId)) {
    throw new Error('The knowledge seed workspace is outside the tenant context.');
  }
  const { uploads, live } = SAMPLE_KNOWLEDGE[workspace];
  const seeded: SeededKnowledgeSource[] = [];
  for (const sample of uploads) {
    const found = await findSource(actor, workspaceId, sample.name);
    if (found) {
      seeded.push({ key: sample.key, sourceId: found, created: false });
      continue;
    }
    const { id } = await addKnowledgeSource(
      actor,
      workspaceId,
      {
        name: sample.name,
        files: sample.files.map((path) => ({ name: fileName(path), bytes: readFile(path) })),
      },
      deps,
    );
    seeded.push({ key: sample.key, sourceId: id, created: true });
  }
  for (const sample of live) {
    const found = await findSource(actor, workspaceId, sample.name);
    seeded.push(
      found
        ? { key: sample.key, sourceId: found, created: false }
        : {
            key: sample.key,
            sourceId: await addLiveSource(actor, workspaceId, sample),
            created: true,
          },
    );
  }

  const byAgent = new Map<AgentId, KnowledgeSourceId[]>();
  for (const sample of [...uploads, ...live]) {
    const sourceId = seeded.find((s) => s.key === sample.key)?.sourceId;
    for (const key of sample.agents) {
      const agentId = agents.find((a) => a.key === key)?.agentId;
      if (!agentId || !sourceId) continue;
      byAgent.set(agentId, [...(byAgent.get(agentId) ?? []), sourceId]);
    }
  }
  for (const [agentId, sourceIds] of byAgent) {
    const agent = await getAgent(actor, workspaceId, agentId);
    const missing = sourceIds.filter((id) => !agent.knowledgeSourceIds.includes(id));
    if (missing.length === 0) continue;
    await setAgentAccess(actor, workspaceId, agentId, {
      expectedUpdatedAt: agent.updatedAt,
      contractIds: agent.contracts.map((c) => c.id),
      knowledgeSourceIds: [...agent.knowledgeSourceIds, ...missing],
      subscribes: agent.subscribes,
      confirmHighRisk: true,
    });
  }
  return seeded;
}
