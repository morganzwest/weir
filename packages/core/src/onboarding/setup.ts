// The setup guide (R4, D-210): progress read from real state, the member's own guide choices, and
// the "Start with a sample" hospitality kit. Every step of the guide calls the same services as
// the full pages; this file only reads facts, stores choices and loads the kit through the seed
// helpers, which go through those services too.

import { randomBytes } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  type ConnectionId,
  type OrgId,
  schema,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { Forbidden, NotFound } from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, count, eq, isNull, ne, sql } from 'drizzle-orm';
import { seedSampleAgents } from '../agents/sample-agents';
import { createConnection } from '../connections/manage';
import { seedSampleContracts } from '../contracts/sample-contracts';
import { newSampleFlowRefs, type SampleFlowRefs } from '../flows/sample-flows';
import { seedSampleFlows } from '../flows/seed';
import type { KnowledgeDeps } from '../knowledge/manage';
import { seedSampleKnowledge } from '../knowledge/sample-sources';
import type { RunsReader } from '../runs/query';
import {
  deriveSetupProgress,
  NO_SETUP_PREFERENCES,
  parseSkippedSteps,
  type SetupFacts,
  type SetupPreferences,
  type SetupProgress,
  type SetupStepKey,
} from './progress';

const {
  agents,
  agentTurns,
  contracts,
  connections,
  flows,
  invitations,
  knowledgeSources,
  mcpConnections,
  members,
  providerCredentials,
  runs,
  setupGuides,
} = schema;

/** Who is looking at the guide: a signed-in member in a workspace. */
export interface SetupReader extends RunsReader {}

function personOf(reader: SetupReader): { orgId: OrgId; userId: UserId; workspaceId: WorkspaceId } {
  const userId = reader.tenant.userId;
  if (!userId) throw new Forbidden('Only a signed-in person has a setup guide.');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return { orgId: reader.tenant.orgId, userId, workspaceId };
}

/**
 * What exists, one fact per step (D-210):
 * provider: a connected model provider in the organisation; knowledge: an indexed (or live,
 * connected) source in the workspace; systems: an MCP server in the workspace; contract, agent: one
 * exists in the workspace; flow: a published (active) flow; try: an agent turn or a test run in the
 * workspace (the Playground produces both); team: an invitation was sent or a second member joined.
 */
async function getSetupFacts(reader: SetupReader): Promise<SetupFacts> {
  authorize(reader, 'runs:read');
  const { orgId, workspaceId } = personOf(reader);
  return withTenant(reader.tenant, async (tx) => {
    const exists = async (query: PromiseLike<unknown[]>) => (await query).length > 0;
    const provider = await exists(
      tx
        .select({ id: providerCredentials.id })
        .from(providerCredentials)
        .where(
          and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.status, 'connected')),
        )
        .limit(1),
    );
    const knowledge = await exists(
      tx
        .select({ id: knowledgeSources.id })
        .from(knowledgeSources)
        .where(
          and(
            eq(knowledgeSources.workspaceId, workspaceId),
            isNull(knowledgeSources.deletedAt),
            sql`${knowledgeSources.status} in ('indexed', 'connected')`,
          ),
        )
        .limit(1),
    );
    const systems = await exists(
      tx
        .select({ id: mcpConnections.id })
        .from(mcpConnections)
        .where(eq(mcpConnections.workspaceId, workspaceId))
        .limit(1),
    );
    const contract = await exists(
      tx
        .select({ id: contracts.id })
        .from(contracts)
        .where(eq(contracts.workspaceId, workspaceId))
        .limit(1),
    );
    const agent = await exists(
      tx
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)))
        .limit(1),
    );
    const flow = await exists(
      tx
        .select({ id: flows.id })
        .from(flows)
        .where(
          and(
            eq(flows.workspaceId, workspaceId),
            isNull(flows.deletedAt),
            eq(flows.status, 'active'),
          ),
        )
        .limit(1),
    );
    const tried =
      (await exists(
        tx
          .select({ id: agentTurns.id })
          .from(agentTurns)
          .where(eq(agentTurns.workspaceId, workspaceId))
          .limit(1),
      )) ||
      (await exists(
        tx
          .select({ id: runs.id })
          .from(runs)
          .where(and(eq(runs.workspaceId, workspaceId), eq(runs.test, true)))
          .limit(1),
      ));
    const invited = await exists(
      tx
        .select({ id: invitations.id })
        .from(invitations)
        .where(eq(invitations.orgId, orgId))
        .limit(1),
    );
    const [team] = await tx
      .select({ n: count() })
      .from(members)
      .where(and(eq(members.orgId, orgId), ne(members.status, 'suspended')));
    return {
      provider,
      knowledge,
      systems,
      contract,
      agent,
      flow,
      try: tried,
      team: invited || (team?.n ?? 0) > 1,
    };
  });
}

async function getSetupPreferences(reader: SetupReader): Promise<SetupPreferences> {
  const { orgId, userId } = personOf(reader);
  const [row] = await withTenant(reader.tenant, (tx) =>
    tx
      .select({
        welcomeSeenAt: setupGuides.welcomeSeenAt,
        guideHiddenAt: setupGuides.guideHiddenAt,
        skippedSteps: setupGuides.skippedSteps,
      })
      .from(setupGuides)
      .where(and(eq(setupGuides.orgId, orgId), eq(setupGuides.userId, userId))),
  );
  if (!row) return NO_SETUP_PREFERENCES;
  return {
    welcomeSeen: row.welcomeSeenAt !== null,
    guideHidden: row.guideHiddenAt !== null,
    skipped: parseSkippedSteps(row.skippedSteps),
  };
}

/** The guide as the person sees it: facts plus their own choices. */
export async function getSetupProgress(reader: SetupReader): Promise<SetupProgress> {
  return span(
    'setup.progress',
    { orgId: reader.tenant.orgId, workspaceId: reader.workspace.id },
    async () => deriveSetupProgress(await getSetupFacts(reader), await getSetupPreferences(reader)),
  );
}

export type SetupChange =
  | { kind: 'welcome_seen' }
  | { kind: 'hide_guide' }
  | { kind: 'show_guide' }
  | { kind: 'skip'; step: SetupStepKey }
  | { kind: 'unskip'; step: SetupStepKey };

/**
 * Stores one of the person's own guide choices (upsert on their row). These are view preferences,
 * like a notification's read mark, so they are not ledgered (D-210); everything the guide creates
 * is, through its own service.
 */
export async function updateSetupGuide(reader: SetupReader, change: SetupChange): Promise<void> {
  const { orgId, userId } = personOf(reader);
  const current = await getSetupPreferences(reader);
  const skipped = new Set(current.skipped);
  if (change.kind === 'skip') skipped.add(change.step);
  if (change.kind === 'unskip') skipped.delete(change.step);
  const now = sql`now()`;
  const values = {
    skippedSteps: parseSkippedSteps([...skipped]),
    updatedAt: now,
    ...(change.kind === 'welcome_seen' ? { welcomeSeenAt: now } : {}),
    ...(change.kind === 'hide_guide' ? { guideHiddenAt: now } : {}),
    ...(change.kind === 'show_guide' ? { guideHiddenAt: null } : {}),
  };
  await withTenant(reader.tenant, (tx) =>
    tx
      .insert(setupGuides)
      .values({ orgId, userId, ...values })
      .onConflictDoUpdate({ target: [setupGuides.orgId, setupGuides.userId], set: values }),
  );
}

/** Placeholder connections the sample flows' HTTP steps name (D-17); never reachable. */
const SAMPLE_CONNECTIONS = {
  smsGateway: { name: 'SMS gateway (sample)', baseUrl: 'https://api.sms-gateway.example' },
  payments: { name: 'Payments (sample)', baseUrl: 'https://api.payments.example' },
} as const;

export interface SampleKitDeps extends KnowledgeDeps {
  vault: Vault;
  /** Reads a knowledge fixture (path relative to packages/knowledge/fixtures). */
  readKnowledgeFile: (fixturePath: string) => Uint8Array;
}

export interface SampleKitResult {
  contracts: number;
  agents: number;
  knowledge: number;
  flows: number;
  /** How many of the above this call created (0 when the kit was already there). */
  created: number;
}

/**
 * "Start with a sample" (R4.1, D-210): loads the hospitality kit (the reference tenant's Arvel
 * Apartments contracts, agents, knowledge and flows) into the person's current workspace through
 * the same services the pages use. Idempotent: every item is matched by name in this workspace
 * and only missing ones are created, so a second click (or a double submit) adds nothing. Scoped to
 * the reader's tenant and workspace by withTenant and the services' own checks.
 */
export async function loadSampleKit(
  reader: SetupReader,
  deps: SampleKitDeps,
): Promise<SampleKitResult> {
  const { orgId, workspaceId } = personOf(reader);
  for (const permission of [
    'contracts:publish',
    'agents:write',
    'flows:publish',
    'api_keys:manage',
  ] as const) {
    authorize(reader, permission);
  }
  const actor = { tenant: reader.tenant, role: reader.role };
  return span('setup.sample_kit', { orgId, workspaceId }, async () => {
    const seededContracts = await seedSampleContracts(actor, workspaceId, 'arvel');
    const seededAgents = await seedSampleAgents(actor, workspaceId, 'arvel', seededContracts);
    const knowledge = await seedSampleKnowledge(
      actor,
      workspaceId,
      'arvel',
      deps.readKnowledgeFile,
      seededAgents,
      deps.queue ? { queue: deps.queue } : {},
    );

    const ensureConnection = async (name: string, baseUrl: string): Promise<ConnectionId> => {
      const [found] = await withTenant(reader.tenant, (tx) =>
        tx
          .select({ id: connections.id })
          .from(connections)
          .where(and(eq(connections.workspaceId, workspaceId), eq(connections.name, name))),
      );
      if (found) return found.id;
      const created = await createConnection(
        actor,
        workspaceId,
        {
          name,
          baseUrl,
          headers: { Authorization: `Bearer sample_${randomBytes(18).toString('base64url')}` },
        },
        { vault: deps.vault },
      );
      return created.id as ConnectionId;
    };

    const placeholders = newSampleFlowRefs();
    const agentId = (key: keyof SampleFlowRefs['agents']) =>
      seededAgents.find((a) => a.key === key)?.agentId ?? placeholders.agents[key];
    const contractId = (key: keyof SampleFlowRefs['contracts']) =>
      seededContracts.find((c) => c.key === key)?.contractId ?? placeholders.contracts[key];
    const sourceId = (key: keyof SampleFlowRefs['knowledge']) =>
      knowledge.find((k) => k.key === key)?.sourceId ?? placeholders.knowledge[key];
    const refs: SampleFlowRefs = {
      contracts: {
        checkin: contractId('checkin'),
        issue: contractId('issue'),
        refund: contractId('refund'),
        dkIssue: contractId('dkIssue'),
        quote: contractId('quote'),
      },
      agents: {
        ops: agentId('ops'),
        maint: agentId('maint'),
        guest: agentId('guest'),
        rev: agentId('rev'),
        dk: agentId('dk'),
        report: agentId('report'),
        source: agentId('source'),
      },
      knowledge: {
        sla: sourceId('sla'),
        handbook: sourceId('handbook'),
        checkin: sourceId('checkin'),
        ngn: sourceId('ngn'),
      },
      connections: {
        smsGateway: await ensureConnection(
          SAMPLE_CONNECTIONS.smsGateway.name,
          SAMPLE_CONNECTIONS.smsGateway.baseUrl,
        ),
        payments: await ensureConnection(
          SAMPLE_CONNECTIONS.payments.name,
          SAMPLE_CONNECTIONS.payments.baseUrl,
        ),
      },
    };
    const seededFlows = await seedSampleFlows(actor, workspaceId, 'arvel', refs);
    const all = [...seededContracts, ...seededAgents, ...knowledge, ...seededFlows];
    return {
      contracts: seededContracts.length,
      agents: seededAgents.length,
      knowledge: knowledge.length,
      flows: seededFlows.length,
      created: all.filter((item) => item.created).length,
    };
  });
}
