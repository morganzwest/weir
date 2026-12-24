// The reference (demo) tenant behind `pnpm db:seed` (D-102, D-111, D-136): the prototype's
// organisation "Northquay Group" with its owner and other members, its three workspaces, the
// "SMS gateway" and "Payments" connections, the Developers keys, contracts, agents, knowledge
// sources, model providers, web chat channels and the prototype's flows (approval and wait steps
// included), all through the real services. Optionally the Phase 2 demo flows (defined in JSON)
// with a connection to the local HTTPS stub, and the demo traffic generator's credentials.
// Idempotent: rows that already exist (matched by email, organisation name, workspace name,
// connection, key, source, channel and flow name) are reused, never changed or duplicated.

import { randomBytes } from 'node:crypto';
import {
  type ConnectionId,
  connections,
  type FlowId,
  flows,
  newId,
  type OrgId,
  providerCredentials,
  schema,
  type TenantCtx,
  type UserId,
  type WebhookId,
  type WorkspaceId,
  webhooks,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import { type ProviderId, signUpSchema } from '@weir/schemas';
import type { Vault } from '@weir/vault';
import { and, eq, isNull } from 'drizzle-orm';
import { activateAgent } from '../agents/manage';
import { getAgent } from '../agents/query';
import { type SeededAgent, seedSampleAgents } from '../agents/sample-agents';
import { createWebchatChannel } from '../channels/webchat';
import { createConnection } from '../connections/manage';
import { type SeededMcpConnection, seedDemoMcpConnection } from '../connectors/demo';
import { type SeededContract, seedSampleContracts } from '../contracts/sample-contracts';
import type { FlowActor } from '../flows/access';
import { createFlow, publishFlow } from '../flows/manage';
import {
  newSampleFlowRefs,
  SAMPLE_WORKSPACES,
  type SampleFlowRefs,
  type SampleWorkspace,
} from '../flows/sample-flows';
import { type SeededFlow, seedSampleFlows } from '../flows/seed';
import { signUpOwner } from '../identity/sign-up';
import { listMemberOrganisations } from '../identity/switcher';
import { type SeededKnowledgeSource, seedSampleKnowledge } from '../knowledge/sample-sources';
import { connectProvider, type ProviderKeyTesters } from '../providers/manage';
import { type SeededApiKey, seedSampleApiKeys } from './sample-api-keys';
import { seedSampleBilling } from './sample-billing';
import { type SeededMember, seedSampleMembers } from './sample-members';
import { seedSampleSpend } from './sample-spend';
import { ensureTrafficCredentials, type TrafficCredentials } from './traffic-credentials';

/** Postgres unique_violation (23505), found on the error or its causes. */
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = current.cause;
  }
  return false;
}

/** The prototype's organisation and workspaces (sim-engine.md §8.2). */
export const REFERENCE_TENANT = {
  organisationName: 'Northquay Group',
  slug: 'nqg',
  owner: { name: 'Morgan West', email: 'morgan.west@nqg.example' },
  workspaces: {
    arvel: { name: 'Arvel Apartments', description: 'Serviced apartments, London' },
    ndk: { name: 'Nordly Apartments', description: 'Serviced apartments, Copenhagen' },
    ngn: { name: 'Northquay Global Network', description: 'Global relocation services' },
  },
  /** D-17 connections used by the seeded HTTP steps (Arvel Apartments). */
  connections: {
    smsGateway: { name: 'SMS gateway', baseUrl: 'https://api.sms-gateway.example' },
    payments: { name: 'Payments', baseUrl: 'https://api.payments.example' },
  },
} as const satisfies {
  workspaces: Record<SampleWorkspace, { name: string; description: string }>;
} & Record<string, unknown>;

/** Name of the connection to the demo's HTTPS stub. */
export const DEMO_STUB_CONNECTION = 'Demo stub';

/** A flow defined in JSON for the Phase 2 demo (infra/demo/phase-2/flows). */
export interface DemoFlowFile {
  name: string;
  description?: string;
  note: string;
  definition: unknown;
}

export interface ReferenceTenantOptions {
  ownerPassword: string;
  ownerEmail?: string;
  /** Better Auth's password hasher, so the owner can sign in to the console. */
  hashPassword: (password: string) => Promise<string>;
  /** Seals the connections' credential headers (SEC-03). */
  vault: Vault;
  /**
   * The Phase 2 demo: a connection named "Demo stub" to `baseUrl` in Arvel Apartments, and the
   * flows built from the JSON files. `flows` receives the connection ID and returns the files.
   */
  demo?: {
    baseUrl: string;
    flows: (connectionId: ConnectionId) => DemoFlowFile[];
  };
  /**
   * Reads a knowledge fixture by its path relative to packages/knowledge/fixtures
   * (`nqg/House rules.pdf`). With it, every workspace's knowledge sources are added and granted to
   * the sample agents (T3.6, D-121, D-136).
   */
  knowledgeFile?: (fixturePath: string) => Uint8Array;
  /**
   * The demo traffic generator's credentials (D-136): pass what the credentials file held (or
   * null); the result's `traffic` holds what it should hold now.
   */
  traffic?: { current: TrafficCredentials | null };
  /**
   * Model provider keys to connect for the organisation (T3.3, D-126), each tested with
   * `keyTesters` and sealed by `vault` through the provider service, as Settings > Model
   * providers does. Providers already connected are left alone.
   */
  providers?: {
    keys: Partial<Record<ProviderId, string>>;
    keyTesters: ProviderKeyTesters;
  };
  /**
   * T7.10: the URL of the stub PMS MCP server for the demo MCP connection in Arvel Apartments
   * (default http://127.0.0.1:4319/mcp, infra/demo/phase-7).
   */
  pmsMcpUrl?: string;
  /**
   * Seals a two-factor secret as Better Auth does (D-200), so the sample members Priya Shah and
   * Sam Okafor show an authenticator app. Without it nobody is enrolled.
   */
  sealTwoFactor?: (plain: string) => Promise<string>;
}

/** A provider the seed connected (`created`) or found connected. Never carries the key. */
interface SeededProvider {
  provider: ProviderId;
  created: boolean;
}

export interface ReferenceTenant {
  /** False when the owner already existed and the run only filled gaps. */
  created: boolean;
  orgId: OrgId;
  slug: string;
  ownerId: UserId;
  ownerEmail: string;
  workspaces: Record<SampleWorkspace, WorkspaceId>;
  connections: { smsGateway: ConnectionId; payments: ConnectionId; demoStub?: ConnectionId };
  /** The prototype's contracts with their version history (T3.1, D-115). */
  contracts: Record<SampleWorkspace, SeededContract[]>;
  /** The prototype's agents with their grants and subscriptions (T3.5, D-120). */
  agents: Record<SampleWorkspace, SeededAgent[]>;
  /** Every workspace's knowledge sources (T3.6, D-121, D-136); empty without `knowledgeFile`. */
  knowledge: SeededKnowledgeSource[];
  /** The prototype's other members and the pending invitation (D-136). */
  members: SeededMember[];
  /** The prototype's Developers keys in Arvel Apartments; never carries a secret (D-136). */
  apiKeys: SeededApiKey[];
  /** The model providers connected from `options.providers` (D-126); empty without it. */
  providers: SeededProvider[];
  flows: Record<SampleWorkspace, SeededFlow[]>;
  demoFlows: SeededFlow[];
  /**
   * The "Website chat" web chat channel in Arvel Apartments (T3.10, D-124). `secret` is set only
   * on the run that created it: it is shown once and only its sealed form is stored.
   */
  webchat: { id: string; slug: string; secret: string | null };
  /** The "Website chat" channels of Arvel Apartments and Nordly Apartments (D-136). */
  webchats: Record<'arvel' | 'ndk', { id: string; slug: string; secret: string | null }>;
  /** The generator's credentials, when `options.traffic` asked for them (D-136). */
  traffic?: { credentials: TrafficCredentials; keysCreated: number };
  /** T7.10: the demo PMS MCP connection of Arvel Apartments. */
  mcpConnection: SeededMcpConnection;
}

/** The seeded web chat channel (D-124). */
const SEED_WEBCHAT = { name: 'Website chat', slug: 'website-chat' } as const;

class ReferenceTenantError extends Error {
  override readonly name = 'ReferenceTenantError';
}

const ownerActor = (userId: UserId) => ({
  kind: 'user',
  id: userId,
  label: REFERENCE_TENANT.owner.name,
});

/** Users have no RLS, so any tenant context can read them. */
async function userIdOf(email: string): Promise<UserId | null> {
  const ctx: TenantCtx = {
    orgId: newId('org'),
    workspaceIds: [],
    actor: { kind: 'system', id: 'seed', label: 'Seed' },
  };
  const [user] = await withTenant(ctx, (tx) =>
    tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.email, email)),
  );
  return user?.id ?? null;
}

/** Creates the owner, organisation and first workspace, or finds them from an earlier run. */
async function ensureOwner(
  options: ReferenceTenantOptions,
  email: string,
): Promise<{ created: boolean; orgId: OrgId; userId: UserId; firstWorkspace: WorkspaceId | null }> {
  const input = signUpSchema.parse({
    name: REFERENCE_TENANT.owner.name,
    email,
    password: options.ownerPassword,
    organisationName: REFERENCE_TENANT.organisationName,
    terms: true,
  });
  const result = await signUpOwner(input, { hashPassword: options.hashPassword });
  if (result.kind === 'created') {
    return {
      created: true,
      orgId: result.orgId,
      userId: result.userId,
      firstWorkspace: result.workspaceId,
    };
  }
  // `closed`: this install has its organisation (ADR 0004), usually from an earlier seed.
  const userId = result.kind === 'closed' ? await userIdOf(email) : result.userId;
  if (!userId) {
    throw new ReferenceTenantError(
      result.kind === 'closed'
        ? 'This install already has an organisation, so the sample tenant cannot be added. Seed an empty database instead.'
        : 'The seed owner was created concurrently.',
    );
  }
  const organisations = await listMemberOrganisations({
    id: userId,
    name: REFERENCE_TENANT.owner.name,
  });
  const org = organisations.find((o) => o.name === REFERENCE_TENANT.organisationName);
  if (!org) {
    throw new ReferenceTenantError(
      `${email} already has an account outside ${REFERENCE_TENANT.organisationName}. Set SEED_OWNER_EMAIL to another address.`,
    );
  }
  return { created: false, orgId: org.id, userId, firstWorkspace: null };
}

/**
 * Seeds the reference tenant. Needs a migrated database configured for `@weir/db`. Safe to run
 * again: an existing tenant is completed, never reset.
 */
export async function seedReferenceTenant(
  options: ReferenceTenantOptions,
): Promise<ReferenceTenant> {
  const email = (options.ownerEmail ?? REFERENCE_TENANT.owner.email).trim().toLowerCase();
  const owner = await ensureOwner(options, email);
  const actor = ownerActor(owner.userId);
  const orgCtx: TenantCtx = { orgId: owner.orgId, workspaceIds: [], userId: owner.userId, actor };

  // Organisation: prototype slug and plan, owner's email verified so they can sign in.
  const slug = await withTenant(orgCtx, async (tx) => {
    await tx
      .update(schema.users)
      .set({ emailVerified: true })
      .where(eq(schema.users.id, owner.userId));
    const update = (db: typeof tx, withSlug: boolean) =>
      db
        .update(schema.organisations)
        // The demo owner has no authenticator, so the demo tenant runs without "Require
        // two-factor"; turn it on in Settings > General to see enforcement (D-160).
        .set({
          plan: 'enterprise',
          requireMfa: false,
          ...(withSlug ? { slug: REFERENCE_TENANT.slug } : {}),
        })
        .where(eq(schema.organisations.id, owner.orgId))
        .returning({ slug: schema.organisations.slug });
    // RLS hides other organisations, so a slug another tenant already holds (a second seeded
    // owner, as the E2E does) only shows up as a unique violation: keep the generated slug then.
    let rows: { slug: string }[];
    try {
      rows = await tx.transaction((sp) => update(sp, true));
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      rows = await update(tx, false);
    }
    const [org] = rows;
    if (!org) throw new ReferenceTenantError('The seed organisation is not visible.');
    return org.slug;
  });

  // Workspaces: the sign-up workspace becomes Arvel Apartments; the others are added once.
  const workspaceIds = {} as Record<SampleWorkspace, WorkspaceId>;
  const existing = await withTenant(orgCtx, (tx) =>
    tx
      .select({ id: schema.workspaces.id, name: schema.workspaces.name })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.orgId, owner.orgId)),
  );
  for (const key of SAMPLE_WORKSPACES) {
    const { name, description } = REFERENCE_TENANT.workspaces[key];
    const found = existing.find((w) => w.name === name);
    if (found) {
      workspaceIds[key] = found.id;
      continue;
    }
    if (key === 'arvel' && owner.firstWorkspace) {
      const id = owner.firstWorkspace;
      await withTenant({ ...orgCtx, workspaceIds: [id] }, (tx) =>
        tx.update(schema.workspaces).set({ name, description }).where(eq(schema.workspaces.id, id)),
      );
      workspaceIds[key] = id;
      continue;
    }
    const id = newId('ws');
    await withTenant({ ...orgCtx, workspaceIds: [id] }, async (tx) => {
      await tx.insert(schema.workspaces).values({ id, orgId: owner.orgId, name, description });
      // D-05 default guardrails, as at sign-up.
      await tx
        .insert(schema.policies)
        .values({ id: newId('pol'), orgId: owner.orgId, workspaceId: id });
      // Genesis entry of the workspace chain (SEC-10, D-09).
      await append(
        tx,
        { ...orgCtx, workspaceIds: [id] },
        {
          workspaceId: id,
          type: 'workspace.created',
          actor,
          subject: { kind: 'workspace', id },
          summary: `Workspace ${name} created`,
          payload: { name, orgId: owner.orgId, primary: false, via: 'seed' },
        },
      );
    });
    workspaceIds[key] = id;
  }

  const tenant: TenantCtx = { ...orgCtx, workspaceIds: Object.values(workspaceIds) };
  const flowActor: FlowActor = { tenant, role: 'owner' };

  // The other members (D-136): approvers decide the seeded approval steps.
  const members = await seedSampleMembers(tenant, owner.orgId, {
    password: options.ownerPassword,
    hashPassword: options.hashPassword,
    primaryWorkspaceId: workspaceIds.arvel,
    ...(options.sealTwoFactor ? { sealTwoFactor: options.sealTwoFactor } : {}),
  });
  // Billing and usage (D-200): the prototype's usage this month and its three paid invoices.
  await seedSampleBilling(tenant, owner.orgId, new Date());

  // Connections (D-17, D-106): the credential is a random placeholder, sealed by the vault.
  const ensureConnection = async (
    workspaceId: WorkspaceId,
    name: string,
    baseUrl: string,
  ): Promise<ConnectionId> => {
    const [found] = await withTenant(tenant, (tx) =>
      tx
        .select({ id: connections.id })
        .from(connections)
        .where(and(eq(connections.workspaceId, workspaceId), eq(connections.name, name))),
    );
    if (found) return found.id;
    const created = await createConnection(
      flowActor,
      workspaceId,
      {
        name,
        baseUrl,
        headers: { Authorization: `Bearer seed_${randomBytes(18).toString('base64url')}` },
      },
      { vault: options.vault },
    );
    return created.id as ConnectionId;
  };
  const { smsGateway, payments } = REFERENCE_TENANT.connections;
  const connectionIds: ReferenceTenant['connections'] = {
    smsGateway: await ensureConnection(workspaceIds.arvel, smsGateway.name, smsGateway.baseUrl),
    payments: await ensureConnection(workspaceIds.arvel, payments.name, payments.baseUrl),
  };

  // The Developers keys (sim-engine §8.7, D-136).
  const sampleKeys = await seedSampleApiKeys(flowActor, workspaceIds.arvel);

  // Contracts (T3.1, D-115) first, so contract-triggered flows carry the real contract IDs.
  const seededContracts = {} as Record<SampleWorkspace, SeededContract[]>;
  for (const key of SAMPLE_WORKSPACES) {
    seededContracts[key] = await seedSampleContracts(flowActor, workspaceIds[key], key);
  }
  const contractId = (key: SeededContract['key']) =>
    Object.values(seededContracts)
      .flat()
      .find((c) => c.key === key)?.contractId;

  // Agents (T3.5, D-120) next, so seeded agent steps carry the real agent IDs.
  const seededAgents = {} as Record<SampleWorkspace, SeededAgent[]>;
  for (const key of SAMPLE_WORKSPACES) {
    seededAgents[key] = await seedSampleAgents(
      flowActor,
      workspaceIds[key],
      key,
      seededContracts[key],
    );
  }
  // Spend (D-283, D-284): 90 days of sample spend for those agents and one spend alert.
  await seedSampleSpend(
    tenant,
    owner.orgId,
    { userId: owner.userId, name: REFERENCE_TENANT.owner.name, workspaceId: workspaceIds.arvel },
    new Date(),
  );

  // Knowledge (T3.6, D-121, D-136): every workspace's sources, indexed by the engine's
  // knowledge.ingest worker, and Arvel's live PMS lookup (D-22).
  const knowledge: SeededKnowledgeSource[] = [];
  if (options.knowledgeFile) {
    for (const key of SAMPLE_WORKSPACES) {
      knowledge.push(
        ...(await seedSampleKnowledge(
          flowActor,
          workspaceIds[key],
          key,
          options.knowledgeFile,
          seededAgents[key],
        )),
      );
    }
  }
  const knowledgeId = (key: SeededKnowledgeSource['key']) =>
    knowledge.find((k) => k.key === key)?.sourceId;

  // Model providers (T3.3, D-126): the keys go through the provider service (test call, sealed).
  const providers: SeededProvider[] = [];
  if (options.providers) {
    const connected = await withTenant(tenant, (tx) =>
      tx
        .select({ provider: providerCredentials.provider })
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.orgId, owner.orgId),
            eq(providerCredentials.status, 'connected'),
          ),
        ),
    );
    const keys = Object.entries(options.providers.keys) as [ProviderId, string | undefined][];
    for (const [provider, apiKey] of keys) {
      if (!apiKey) continue;
      if (connected.some((row) => row.provider === provider)) {
        providers.push({ provider, created: false });
        continue;
      }
      await connectProvider(
        { tenant, role: 'owner' },
        { provider, apiKey },
        { vault: options.vault, keyTesters: options.providers.keyTesters },
      );
      providers.push({ provider, created: true });
    }
    // Disconnecting a provider pauses its agents (D-117) and reconnecting does not resume them.
    // When this run reconnected a provider, its paused sample agents are resumed through the
    // service (ledger `agent.activated`), so the demo tenant answers again (D-136).
    const reconnected = new Set(providers.filter((p) => p.created).map((p) => p.provider));
    if (reconnected.size > 0) {
      for (const key of SAMPLE_WORKSPACES) {
        for (const seededAgent of seededAgents[key]) {
          const agent = await getAgent(flowActor, workspaceIds[key], seededAgent.agentId);
          if (agent.status === 'paused' && reconnected.has(agent.provider)) {
            await activateAgent(flowActor, workspaceIds[key], seededAgent.agentId);
          }
        }
      }
    }
  }

  // Flows (D-102): every reference is real once knowledge is seeded; without `knowledgeFile` the
  // knowledge steps keep placeholder source IDs.
  const placeholders = newSampleFlowRefs();
  const agentIds = Object.fromEntries(
    Object.values(seededAgents)
      .flat()
      .map((agent) => [agent.key, agent.agentId]),
  ) as Partial<SampleFlowRefs['agents']>;
  const refs = {
    ...placeholders,
    agents: { ...placeholders.agents, ...agentIds },
    knowledge: {
      ...placeholders.knowledge,
      sla: knowledgeId('sla') ?? placeholders.knowledge.sla,
      handbook: knowledgeId('handbook') ?? placeholders.knowledge.handbook,
      checkin: knowledgeId('checkin') ?? placeholders.knowledge.checkin,
      ngn: knowledgeId('ngn') ?? placeholders.knowledge.ngn,
    },
    contracts: {
      checkin: contractId('checkin') ?? placeholders.contracts.checkin,
      issue: contractId('issue') ?? placeholders.contracts.issue,
      refund: contractId('refund') ?? placeholders.contracts.refund,
      dkIssue: contractId('dkIssue') ?? placeholders.contracts.dkIssue,
      quote: contractId('quote') ?? placeholders.contracts.quote,
    },
    connections: connectionIds,
  };
  const seededFlows = {} as Record<SampleWorkspace, SeededFlow[]>;
  for (const key of SAMPLE_WORKSPACES) {
    seededFlows[key] = await seedSampleFlows(flowActor, workspaceIds[key], key, refs);
  }

  // The web chat channels (T3.10, D-124; Nordly Apartments' since D-136), unless they are there.
  const ensureWebchat = async (workspaceId: WorkspaceId) => {
    const [chat] = await withTenant(tenant, (tx) =>
      tx
        .select({ id: webhooks.id })
        .from(webhooks)
        .where(and(eq(webhooks.workspaceId, workspaceId), eq(webhooks.slug, SEED_WEBCHAT.slug))),
    );
    if (chat) return { id: chat.id, slug: SEED_WEBCHAT.slug, secret: null };
    const created = await createWebchatChannel(flowActor, workspaceId, SEED_WEBCHAT, {
      vault: options.vault,
    });
    return { id: created.id, slug: created.slug, secret: created.secret };
  };
  const webchats = {
    arvel: await ensureWebchat(workspaceIds.arvel),
    ndk: await ensureWebchat(workspaceIds.ndk),
  };
  const webchat = webchats.arvel;

  // T7.10: the demo PMS MCP connection; its read-only tools go to the Guest Experience agent.
  const guestAgent = seededAgents.arvel.find((a) => a.key === 'guest')?.agentId;
  const mcpConnection = await seedDemoMcpConnection(flowActor, workspaceIds.arvel, {
    vault: options.vault,
    ...(options.pmsMcpUrl ? { url: options.pmsMcpUrl } : {}),
    ...(guestAgent ? { agentId: guestAgent } : {}),
  });

  const demoFlows: SeededFlow[] = [];
  if (options.demo) {
    const stub = await ensureConnection(
      workspaceIds.arvel,
      DEMO_STUB_CONNECTION,
      options.demo.baseUrl,
    );
    connectionIds.demoStub = stub;
    for (const file of options.demo.flows(stub)) {
      demoFlows.push(await ensureDemoFlow(flowActor, workspaceIds.arvel, file));
    }
  }

  const traffic = options.traffic
    ? await ensureTrafficCredentials({
        manager: flowActor,
        orgSlug: slug,
        workspaces: workspaceIds,
        webchats: {
          arvel: { id: webchats.arvel.id as WebhookId, slug: webchats.arvel.slug },
          ndk: { id: webchats.ndk.id as WebhookId, slug: webchats.ndk.slug },
        },
        current: options.traffic.current,
        vault: options.vault,
      })
    : undefined;

  return {
    created: owner.created,
    orgId: owner.orgId,
    slug,
    ownerId: owner.userId,
    ownerEmail: email,
    workspaces: workspaceIds,
    connections: connectionIds,
    contracts: seededContracts,
    agents: seededAgents,
    knowledge,
    members,
    apiKeys: sampleKeys,
    providers,
    flows: seededFlows,
    demoFlows,
    webchat: { id: webchat.id, slug: webchat.slug, secret: webchat.secret },
    webchats,
    mcpConnection,
    ...(traffic ? { traffic } : {}),
  };
}

/** Creates and publishes a demo flow unless a flow with its name exists. */
async function ensureDemoFlow(
  actor: FlowActor,
  workspaceId: WorkspaceId,
  file: DemoFlowFile,
): Promise<SeededFlow> {
  const [found] = await withTenant(actor.tenant, (tx) =>
    tx
      .select({ id: flows.id })
      .from(flows)
      .where(
        and(eq(flows.workspaceId, workspaceId), eq(flows.name, file.name), isNull(flows.deletedAt)),
      ),
  );
  if (found) return { key: file.name, flowId: found.id, version: null, created: false };
  const flow = await createFlow(actor, workspaceId, {
    name: file.name,
    ...(file.description ? { description: file.description } : {}),
    draft: file.definition as Parameters<typeof createFlow>[2]['draft'],
  });
  const published = await publishFlow(actor, workspaceId, flow.id, {
    expectedRevision: flow.draftRevision,
    note: file.note,
  });
  return {
    key: file.name,
    flowId: flow.id as FlowId,
    version: published.version.version,
    created: true,
  };
}
