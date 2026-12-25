// Tenant isolation suite fixture (T8.2, SPEC §12.2, SEC-01, SEC-02, D-177).
//
// Seeds two complete reference tenants (the prototype's NQG data, built through the real services)
// into a Testcontainers Postgres: "A" is the caller, "B" is the foreign tenant whose IDs every
// route, server action and service is called with. B gets extra activity (events, runs, steps,
// approvals, notifications) so that every tenant table holds rows of both tenants.
//
// The helpers read B's rows as the postgres superuser (outside RLS) to collect every ID B owns and
// to fingerprint B's data, so the suites can prove that nothing of B was returned or changed.
//
// Test-only (packages/core/src/test): exported as `@weir/core/test/isolation-fixture` for the
// api and web isolation suites.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthzContext } from '@weir/auth/authz';
import {
  agentPreviews,
  agents,
  aircallConnections,
  findOAuthTokenByPrefix,
  hubspotConnections,
  type JobQueue,
  knowledgeSharepoint,
  knowledgeSources,
  newId,
  type OrgId,
  type RunId,
  type ScimTokenId,
  schema,
  stripeConnections,
  type TenantCtx,
  type UserId,
  type VoiceId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish, raiseHandoff } from '@weir/gateway';
import {
  API_KEY_SCOPES,
  aircallCredentialsPurpose,
  aircallWebhookTokenPurpose,
  blankFlowDraft,
  DEFAULT_REPLY_STYLE,
  type FlowDraft,
  hubspotTokenPurpose,
  mcpOAuthPrefix,
  pushSubscriptionSecretPurpose,
  SHAREPOINT_PLUGIN,
  STRIPE_WEIR_EVENTS,
  sharepointSecretPurpose,
  stripeKeyPurpose,
  stripeWebhookSecretPurpose,
} from '@weir/schemas';
import { scriptedProviders, type TestPostgres } from '@weir/testing';
import type { Vault } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { runAgentTests, saveAgentTest, setAgentTestSettings } from '../agents/tests';
import { createVoice } from '../agents/voices';
import { createApiKey } from '../api-keys/manage';
import { signWebhookBody } from '../channels/signature';
import { authenticateWebhookDelivery, receiveWebchatMessage } from '../channels/webchat';
import { ensureRedactionKey } from '../connectors/policy';
import { createFlow, publishFlow } from '../flows/manage';
import { saveHandoffSettings } from '../handoffs/manage';
import { resolveWorkspaceAccess, type WorkspaceAccess } from '../identity/tenancy';
import { updateAircallAction } from '../integrations/aircall';
import { updateHubspotAction } from '../integrations/hubspot-actions';
import { updateStripeAction } from '../integrations/stripe-actions';
import { createTeamsTarget } from '../integrations/teams';
import { registerMcpClient } from '../mcp-oauth/clients';
import { authorizeMcpClient } from '../mcp-oauth/consent';
import { pkceS256 } from '../mcp-oauth/secret';
import { exchangeMcpToken } from '../mcp-oauth/tokens';
import { updateSetupGuide } from '../onboarding/setup';
import { setUpDecisionEngine } from '../providers/decision-engines';
import { secretsVaultFromEnv } from '../providers/vault';
import { createScimGroup, createScimUser } from '../scim/provisioning';
import { createScimToken } from '../scim/tokens';
import { type ReferenceTenant, seedReferenceTenant } from '../seed/reference-tenant';
import { rollupOrgUsage } from '../settings/usage';
import { addSsoDomain } from '../sso/sso';
import { createWebhook, receiveWebhookDelivery } from '../webhooks/webhooks';

const { alertPreferences, approvals, memberCovers, notifications, pushSubscriptions, runs, steps } =
  schema;
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'knowledge', 'fixtures');

/** What a console request carries once getTenantContext has resolved it (apps/console). */
export type IsolationActor = WorkspaceAccess &
  AuthzContext & { user: { id: string; name: string; email: string } };

export interface IsolationTenant {
  seed: ReferenceTenant;
  orgId: OrgId;
  slug: string;
  ownerId: UserId;
  /** Arvel Apartments, where the seed puts most of its data. */
  workspaceId: WorkspaceId;
  /** The owner in Arvel Apartments, as the console resolves it. */
  actor: IsolationActor;
  /** withTenant context for the whole organisation (every workspace). */
  tenant: TenantCtx;
  /** A key with every scope in Arvel Apartments: the API caller. */
  apiKey: { id: string; secret: string };
  /** An organisation SCIM token. */
  scimToken: string;
  scimTokenId: ScimTokenId;
  /** An MCP client the owner authorised in Arvel Apartments through OAuth (D-263 to D-265). */
  mcpOAuth: McpOAuthFixture;
  vault: Vault;
}

export interface McpOAuthFixture {
  clientId: string;
  grantId: string;
  accessToken: string;
  refreshToken: string;
}

export interface IsolationTenants {
  a: IsolationTenant;
  b: IsolationTenant;
  /** Every ID-like value (TypeID) in B's rows, by table. */
  foreign: ForeignIds;
}

export interface ForeignIds {
  /** table -> IDs (the `id` column) of B's rows. */
  byTable: Map<string, string[]>;
  /** table -> how many rows B has there. */
  rowCounts: Map<string, number>;
  /** Every TypeID found anywhere in B's rows (ids, foreign keys, JSON payloads). */
  all: Set<string>;
  /** The first ID of a table, failing loudly when B has none (the suite needs one). */
  first: (table: string) => string;
  /** B's IDs with a TypeID prefix (`run`, `apr`, ...), row IDs first. */
  byPrefix: (prefix: string) => string[];
}

const hashPassword = async (password: string) => `test-hash:${password.length}`;
const providerKeys = {
  anthropic: 'sk-weir-fake-anthropic-demo-key',
  openai: 'sk-weir-fake-openai-demo-key',
  google: 'sk-weir-fake-google-demo-key',
} as const;

/**
 * The vault the seed and the apps share: a throwaway KEK file in WEIR_KEK_LOCAL_FILE, so
 * `secretsVaultFromEnv` in the api opens what the seed sealed, and org data keys are stored.
 */
function sharedVault(): Vault {
  if (!process.env.WEIR_KEK_LOCAL_FILE) {
    const file = join(mkdtempSync(join(tmpdir(), 'weir-isolation-')), 'kek');
    writeFileSync(file, `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
    process.env.WEIR_KEK_LOCAL_FILE = file;
  }
  return secretsVaultFromEnv(process.env);
}

async function seedTenant(email: string, vault: Vault): Promise<IsolationTenant> {
  const seed = await seedReferenceTenant({
    ownerEmail: email,
    ownerPassword: 'correct horse battery staple',
    hashPassword,
    vault,
    knowledgeFile: (path) => new Uint8Array(readFileSync(join(FIXTURES, path))),
    providers: { keys: providerKeys, keyTesters: scriptedProviders().adapters },
  });
  const workspaceId = seed.workspaces.arvel;
  const access = await resolveWorkspaceAccess(
    { id: seed.ownerId, name: 'Morgan West' },
    seed.slug,
    workspaceId,
  );
  if (!access) throw new Error('The seeded owner cannot open Arvel Apartments.');
  const actor: IsolationActor = {
    ...access,
    role: access.member.role,
    user: { id: seed.ownerId, name: 'Morgan West', email },
  };
  const created = await createApiKey(actor, workspaceId, {
    name: 'Isolation suite',
    scopes: [...API_KEY_SCOPES],
    expiresInDays: 30,
  });
  const scim = await createScimToken(actor, { expiresInDays: 30 });
  const mcpOAuth = await authoriseMcpClient(seed.ownerId, seed.slug, workspaceId);
  // The owner has answered the setup guide's welcome (setup_guides, D-210).
  await updateSetupGuide(actor, { kind: 'welcome_seen' });
  return {
    vault,
    seed,
    orgId: seed.orgId,
    slug: seed.slug,
    ownerId: seed.ownerId,
    workspaceId,
    actor,
    tenant: {
      orgId: seed.orgId,
      workspaceIds: Object.values(seed.workspaces),
      userId: seed.ownerId,
      actor: { kind: 'user', id: seed.ownerId, label: 'Morgan West' },
    },
    apiKey: { id: created.key.id, secret: created.secret },
    scimToken: scim.token,
    scimTokenId: scim.view.id,
    mcpOAuth,
  };
}

const PKCE_VERIFIER = 'isolation-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
const LOOPBACK_REDIRECT = 'http://127.0.0.1:8976/callback';

/** Registers a public MCP client, lets the owner allow it and exchanges the code (D-263). */
async function authoriseMcpClient(
  ownerId: UserId,
  orgSlug: string,
  workspaceId: WorkspaceId,
): Promise<McpOAuthFixture> {
  const registered = await registerMcpClient({
    client_name: 'Isolation MCP client',
    redirect_uris: [LOOPBACK_REDIRECT],
    token_endpoint_auth_method: 'none',
  });
  if (!registered.ok) throw new Error('The MCP client was not registered.');
  const clientId = registered.value.client_id;
  const person = {
    id: ownerId,
    name: 'Morgan West',
    // Organisations require two-factor by default (D-36): a passkey session meets it.
    factors: { totpEnabled: false, signInMethod: 'passkey' as const },
  };
  const request = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: LOOPBACK_REDIRECT,
    code_challenge: pkceS256(PKCE_VERIFIER),
    code_challenge_method: 'S256',
    state: 'isolation',
    scope: 'contracts:call',
  };
  const outcome = await authorizeMcpClient(person, request, {
    org: orgSlug,
    workspaceId,
    scopes: ['contracts:call'],
  });
  if (outcome.kind !== 'redirect') throw new Error('The owner could not authorise the client.');
  const code = new URL(outcome.url).searchParams.get('code');
  if (!code) throw new Error('No authorization code came back.');
  const tokens = await exchangeMcpToken(
    {
      grant_type: 'authorization_code',
      code,
      code_verifier: PKCE_VERIFIER,
      redirect_uri: LOOPBACK_REDIRECT,
      client_id: clientId,
    },
    { clientId, clientSecret: null },
  );
  if (!tokens.ok) throw new Error('The authorization code was not exchanged.');
  const access = await findOAuthTokenByPrefix(mcpOAuthPrefix(tokens.value.access_token));
  if (!access) throw new Error('The access token was not stored.');
  return {
    clientId,
    grantId: access.grantId,
    accessToken: tokens.value.access_token,
    refreshToken: tokens.value.refresh_token,
  };
}

const quietQueue: JobQueue = {
  async send() {
    return '1';
  },
  async schedule() {
    return '1';
  },
  async cancelQueued() {
    return 0;
  },
};

const PROBE_EVENT = 'isolation.probe.requested';

/**
 * Activity the seed does not create (the engine is not running here): a flow of its own that an
 * event routes to, its run parked on an approval step the way the engine parks it, and a
 * notification, so the event, run, step, approval and notification tables hold the tenant's rows.
 */
async function addActivity(t: IsolationTenant): Promise<void> {
  const tenant: TenantCtx = { ...t.tenant, workspaceIds: [t.workspaceId] };
  // D-307, D-309: Jev set up with a key (tested by a fake), so decision_engines holds a row of
  // each tenant and each workspace has Ask Jev.
  await setUpDecisionEngine(
    t.actor,
    { engine: 'jev', apiKey: `tsk_isolation_${t.workspaceId}` },
    { vault: t.vault, jev: { listModels: async () => [] } },
  );
  const blank = blankFlowDraft({ kind: 'event', name: PROBE_EVENT });
  const draft: FlowDraft = {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'ok',
        type: 'approval',
        name: 'Finance approval',
        x: 400,
        y: 180,
        cfg: { title: 'Refund needs Finance approval', role: 'approver', sla: 'PT4H' },
      },
      {
        id: 'pay',
        type: 'emit',
        name: 'Tell guest',
        x: 700,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: {} },
      },
    ],
    edges: [
      { id: 'n1-ok-out', from: 'n1', to: 'ok', port: 'out' },
      { id: 'ok-pay-approved', from: 'ok', to: 'pay', port: 'approved' },
    ],
  };
  const flow = await createFlow(t.actor, t.workspaceId, { name: 'Isolation probe', draft });
  await publishFlow(t.actor, t.workspaceId, flow.id, { expectedRevision: 1, note: 'First' });
  const result = await publish(
    tenant,
    {
      workspaceId: t.workspaceId,
      name: PROBE_EVENT,
      data: { reservationId: 'AA-26001' },
      source: { kind: 'human', id: t.ownerId, label: 'Morgan West' },
      principal: { kind: 'session', userId: t.ownerId },
    },
    { clock: { now: () => new Date() }, router: createFlowRouter({ queue: quietQueue }) },
  );
  const runId = result.routed.runIds[0] as RunId | undefined;
  if (!runId) throw new Error('The probe event did not start a run.');
  const stepId = newId('stp');
  const now = new Date().toISOString();
  await withTenant(tenant, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run) throw new Error('The probe run is missing.');
    await tx
      .update(runs)
      .set({
        status: 'waiting',
        cursor: 'ok',
        startedAt: now,
        waitFor: { kind: 'approval', nodeId: 'ok', stepId, since: now },
      })
      .where(eq(runs.id, runId));
    await tx.insert(steps).values({
      id: stepId,
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      runId,
      nodeId: 'ok',
      name: 'Finance approval',
      type: 'approval',
      status: 'waiting',
      startedAt: now,
    });
    await tx.insert(approvals).values({
      id: newId('apr'),
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      runId,
      stepId,
      flowId: run.flowId,
      nodeId: 'ok',
      stepName: 'Finance approval',
      title: 'Refund needs Finance approval',
      role: 'approver',
      sla: 'PT4H',
      slaDueAt: new Date(Date.now() + 4 * 3_600_000).toISOString(),
      risk: 'high',
      context: { reservationId: 'AA-26001' },
      correlationId: run.correlationId,
    });
    await tx.insert(notifications).values({
      id: newId('ntf'),
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      userId: t.ownerId,
      kind: 'approval_needed',
      title: 'Approval needed',
      body: 'Refund needs Finance approval',
      href: `runs/${runId}`,
      subjectId: runId,
      dedupeKey: `isolation:${runId}`,
    });
  });
  await addChannelActivity(t);
  await addIntegrations(t);
  await addVoices(t);
  await addAlerts(t);
  await addSharepointSource(t);
  await addHandoffs(t);
  await addIdentityActivity(t);
  await addAgentTests(t);
}

/** An agent test suite with one test and a queued run of it (D-287 to D-290). */
async function addAgentTests(t: IsolationTenant): Promise<void> {
  const agentId = t.seed.agents.arvel[0]?.agentId;
  if (!agentId) throw new Error('The seed has no agent in Arvel Apartments.');
  await setAgentTestSettings(t.actor, t.workspaceId, agentId, { runAfterChange: true });
  await saveAgentTest(t.actor, t.workspaceId, agentId, {
    test: {
      name: 'Early check-in',
      message: 'Can I check in early?',
      guest: { name: 'Jane Smith', reservationId: 'AA-26001' },
      expect: { action: 'reply', replyIncludes: ['check-in'] },
    },
  });
  await runAgentTests(t.actor, t.workspaceId, agentId, {}, { queue: quietQueue });
}

/**
 * A shared voice with an agent on it, and a "How this sounds" preview's usage row (D-230, D-232).
 * The preview row is stored directly: writing one asks a model provider.
 */
async function addVoices(t: IsolationTenant): Promise<void> {
  const voice = await createVoice(t.actor, t.workspaceId, {
    name: 'House voice',
    style: { ...DEFAULT_REPLY_STYLE, tone: 'warm' },
  });
  const agent = t.seed.agents.arvel[0];
  if (!agent) throw new Error('The seed has no agents in Arvel Apartments.');
  await withTenant(t.tenant, async (tx) => {
    await tx
      .update(agents)
      .set({ voiceId: voice.id as VoiceId, replyStyle: {} })
      .where(eq(agents.id, agent.agentId));
    await tx.insert(agentPreviews).values({
      id: newId('prv'),
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      agentId: agent.agentId,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      tokensIn: 120,
      tokensOut: 80,
      costMicroPence: 1_000,
      createdBy: t.ownerId,
    });
  });
}

/**
 * A SharePoint knowledge source with its connection (stored directly: connecting one asks
 * Microsoft about the app), D-250. No sync is due, so the cron never picks it up here.
 */
async function addSharepointSource(t: IsolationTenant): Promise<void> {
  const id = newId('ks');
  const secretEnc = await t.vault.encrypt(
    { orgId: t.orgId, purpose: sharepointSecretPurpose(id) },
    'Q~isolation-fake-client-secret-0001',
  );
  await withTenant(t.tenant, async (tx) => {
    await tx.insert(knowledgeSources).values({
      id,
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      name: 'SharePoint policies',
      kind: 'plugin',
      plugin: SHAREPOINT_PLUGIN,
      config: { siteName: 'Policies', siteUrl: 'https://contoso.sharepoint.com/sites/policies' },
      status: 'indexed',
      progress: 100,
    });
    await tx.insert(knowledgeSharepoint).values({
      sourceId: id,
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      directoryId: '0d3f5c1e-1111-4222-8333-944455556666',
      clientId: '7a1b2c3d-4e5f-4061-8728-394a5b6c7d8e',
      secretEnc,
      siteId:
        'contoso.sharepoint.com,11111111-2222-3333-4444-555555555555,66666666-7777-8888-9999-000000000000',
      siteName: 'Policies',
      siteUrl: 'https://contoso.sharepoint.com/sites/policies',
      siteHost: 'contoso.sharepoint.com',
      targets: [
        { libraryId: 'b!lib1', libraryName: 'Documents', folderId: null, folderPath: null },
      ],
      createdBy: t.ownerId,
    });
  });
}

/**
 * Hand-off settings (through the service) and a hand-off of the web chat conversation (through
 * the gateway, as the router raises them), D-275 and D-276.
 */
async function addHandoffs(t: IsolationTenant): Promise<void> {
  const [connection] = await withTenant(t.tenant, (tx) =>
    tx
      .select({ id: hubspotConnections.id })
      .from(hubspotConnections)
      .where(eq(hubspotConnections.workspaceId, t.workspaceId)),
  );
  await saveHandoffSettings(t.actor, t.workspaceId, {
    bellRole: 'builder',
    teams: true,
    hubspot: true,
    hubspotComment: true,
    hubspotAssignees: connection
      ? [{ connectionId: connection.id, actorId: 'A-901', name: 'Front desk' }]
      : [],
  });
  await withTenant(t.tenant, (tx) =>
    raiseHandoff(
      tx,
      t.tenant,
      {
        workspaceId: t.workspaceId,
        trigger: 'contract',
        actor: { kind: 'agent', id: 'isolation-agent', label: 'Guest assistant' },
        reason: 'The guest asked for a person.',
        summary: 'Early check-in request.',
        conversationId: 'isolation-conversation',
        sourceKey: `isolation:${t.workspaceId}`,
        now: new Date(),
      },
      { queue: quietQueue },
    ),
  );
}

/**
 * A HubSpot connection (stored directly: connecting one asks HubSpot about the token) with one CRM
 * action turned on (through the service, D-243), a Teams channel (through the service), D-218 and
 * D-219, and the workspace's redaction key (D-223).
 */
async function addIntegrations(t: IsolationTenant): Promise<void> {
  const id = newId('hsc');
  const now = new Date().toISOString();
  const tokenEnc = await t.vault.encrypt(
    { orgId: t.orgId, purpose: hubspotTokenPurpose(id) },
    'pat-eu1-isolation-fake-token',
  );
  await withTenant(t.tenant, (tx) =>
    tx.insert(hubspotConnections).values({
      id,
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      name: 'Guest help desk',
      portalId: '20000002',
      uiDomain: 'app-eu1.hubspot.com',
      tokenEnc,
      replyAsActor: 'A-900',
      replyAsName: 'Guest Team',
      messagesAfter: now,
      ticketsAfter: now,
    }),
  );
  await updateHubspotAction(t.actor, t.workspaceId, id, 'update_contact', { enabled: true });
  // D-351: an Aircall connection with its webhook (stored directly: connecting one asks Aircall),
  // and one action turned on through the service.
  const aircallId = newId('acn');
  const credentialsEnc = await t.vault.encrypt(
    { orgId: t.orgId, purpose: aircallCredentialsPurpose(aircallId) },
    JSON.stringify({ apiId: 'isolation-id', apiToken: 'isolation-fake-token' }),
  );
  const webhookTokenEnc = await t.vault.encrypt(
    { orgId: t.orgId, purpose: aircallWebhookTokenPurpose(aircallId) },
    'isolation-fake-webhook-token',
  );
  await withTenant(t.tenant, (tx) =>
    tx.insert(aircallConnections).values({
      id: aircallId,
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      name: 'Reservations line',
      companyName: 'Isolation',
      credentialsEnc,
      webhookId: 'c2501111-8a69-4342-bb34-000000000001',
      webhookTokenEnc,
    }),
  );
  await updateAircallAction(t.actor, t.workspaceId, aircallId, 'tag_call', { enabled: true });
  // D-350: a Stripe connection with its endpoint (stored directly: connecting one asks Stripe),
  // and one action turned on through the service.
  const stripeId = newId('stc');
  const keyEnc = await t.vault.encrypt(
    { orgId: t.orgId, purpose: stripeKeyPurpose(stripeId) },
    'rk_test_isolationfake0000',
  );
  const webhookSecretEnc = await t.vault.encrypt(
    { orgId: t.orgId, purpose: stripeWebhookSecretPurpose(stripeId) },
    'whsec_isolationfake',
  );
  await withTenant(t.tenant, (tx) =>
    tx.insert(stripeConnections).values({
      id: stripeId,
      orgId: t.orgId,
      workspaceId: t.workspaceId,
      name: 'Payments',
      mode: 'test',
      keyEnc,
      keyHint: '0000',
      events: [...STRIPE_WEIR_EVENTS],
      endpointId: 'we_isolation',
      webhookSecretEnc,
    }),
  );
  await updateStripeAction(t.actor, t.workspaceId, stripeId, 'find_customer', { enabled: true });
  await createTeamsTarget(
    t.actor,
    t.workspaceId,
    {
      name: 'Approvals channel',
      url: 'https://prod-01.westeurope.logic.azure.com/workflows/isolation/triggers/manual/paths/invoke?sig=isolation-fake',
    },
    { vault: t.vault },
  );
  await ensureRedactionKey(t.tenant, t.workspaceId, t.vault);
}

/**
 * The owner's alert choices and a browser device, and an out-of-office cover for an admin
 * (D-280, D-281, D-282), stored directly: the services need a clock, VAPID keys and a browser.
 */
async function addAlerts(t: IsolationTenant): Promise<void> {
  const admin = t.seed.members.find((m) => m.role === 'admin' && m.status === 'active');
  const approver = t.seed.members.find((m) => m.role === 'approver' && m.status === 'active');
  if (!admin || !approver) throw new Error('The seed has no active admin and approver.');
  const deviceId = newId('psh');
  const subscriptionEnc = await t.vault.encrypt(
    { orgId: t.orgId, purpose: pushSubscriptionSecretPurpose(deviceId) },
    JSON.stringify({
      endpoint: 'https://fcm.googleapis.com/fcm/send/isolation',
      p256dh: 'x',
      auth: 'y',
    }),
  );
  await withTenant(t.tenant, async (tx) => {
    await tx.insert(alertPreferences).values({
      id: newId('alp'),
      orgId: t.orgId,
      userId: t.ownerId,
      emailKinds: ['approval_needed'],
      pushKinds: ['approval_needed', 'approval_delegated'],
    });
    await tx.insert(pushSubscriptions).values({
      id: deviceId,
      orgId: t.orgId,
      userId: t.ownerId,
      endpointHash: randomBytes(32).toString('hex'),
      endpointHost: 'fcm.googleapis.com',
      subscriptionEnc,
      deviceLabel: 'Chrome on Windows',
    });
    await tx.insert(memberCovers).values({
      id: newId('cov'),
      orgId: t.orgId,
      userId: admin.id as UserId,
      coverUserId: approver.id as UserId,
      startsOn: '2026-12-01',
      endsOn: '2027-01-15',
      createdBy: admin.id as UserId,
    });
  });
}

/** A delivery on a plain webhook and a guest message on the seeded web chat channel. */
async function addChannelActivity(t: IsolationTenant): Promise<void> {
  const now = new Date();
  const deliver = async (slug: string, secret: string, body: string) => {
    const raw = new TextEncoder().encode(body);
    const auth = await authenticateWebhookDelivery({
      workspaceId: t.workspaceId,
      slug,
      header: signWebhookBody(secret, raw, Math.floor(now.getTime() / 1000)),
      rawBody: raw,
      now,
      vault: t.vault,
    });
    if (auth.kind !== 'ok') throw new Error(`The ${slug} delivery was refused.`);
    return { auth, raw };
  };
  const hook = await createWebhook(
    t.actor,
    t.workspaceId,
    { name: 'PMS bookings', eventName: 'pms.booking.created' },
    { vault: t.vault },
  );
  const plain = await deliver(hook.webhook.slug, hook.secret, '{"reservationId":"AA-26001"}');
  await receiveWebhookDelivery(plain.auth.webhook, plain.raw, plain.auth.signedAt);
  const chat = t.seed.webchat;
  if (chat.secret) {
    const body = JSON.stringify({
      messageId: 'isolation-m1',
      conversationId: 'isolation-conversation',
      message: 'Can I check in early?',
      guest: { name: 'Jane Smith', reservationId: 'AA-26001' },
    });
    const guest = await deliver(chat.slug, chat.secret, body);
    await receiveWebchatMessage(guest.auth.webhook, JSON.parse(body));
  }
}

/** SCIM users and groups, a claimed SSO domain, an invoice and the usage roll-up. */
async function addIdentityActivity(t: IsolationTenant): Promise<void> {
  const principal = { tokenId: t.scimTokenId, orgId: t.orgId };
  const base = 'https://api.weir.test/scim/v2';
  const domain = `${t.slug}.isolation.example`;
  const user = await createScimUser(
    principal,
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      externalId: `ext-${t.slug}`,
      userName: `amelia.hart@${domain}`,
      active: true,
      emails: [{ primary: true, type: 'work', value: `amelia.hart@${domain}` }],
      name: { formatted: 'Amelia Hart', familyName: 'Hart', givenName: 'Amelia' },
    },
    base,
  );
  const userId = (user.resource as { id?: string }).id;
  await createScimGroup(
    principal,
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      displayName: 'Front office',
      members: userId ? [{ value: userId }] : [],
    },
    base,
  );
  await addSsoDomain(t.actor, { domain });
  // Nothing writes invoices any more, but the table stays and older installs hold rows.
  await withTenant(t.tenant, (tx) =>
    tx.insert(schema.invoices).values({
      orgId: t.orgId,
      number: 'INV-2026-011',
      amountPence: 184_000,
      periodStart: '2026-11-01T00:00:00Z',
      periodEnd: '2026-11-30T00:00:00Z',
      issuedAt: '2026-12-02T09:00:00Z',
      status: 'paid',
    }),
  );
  await rollupOrgUsage(t.orgId, new Date());
}

/** Seeds A and B. The database must be migrated and configured for `@weir/db`. */
export async function seedIsolationTenants(pg: TestPostgres): Promise<IsolationTenants> {
  const vault = sharedVault();
  const a = await seedTenant('owner@alpha.example', vault);
  const b = await seedTenant('owner@bravo.example', vault);
  await addActivity(a);
  await addActivity(b);
  const ownIds = (await foreignIds(pg, a.orgId)).all;
  const foreign = await foreignIds(pg, b.orgId);
  // Global references (priced models, the people both organisations share) are not B's.
  for (const id of ownIds) foreign.all.delete(id);
  return { a, b, foreign };
}

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** Tables (public schema) with an `org_id` column: where tenant rows live. */
export async function tenantTables(pg: TestPostgres): Promise<string[]> {
  const out = await pg.psql(
    `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
     where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1`,
  );
  return out.split('\n').filter(Boolean);
}

const TYPEID = /\b[a-z]{2,8}_[0-7][0-9a-hjkmnp-tv-z]{25}\b/g;

/** Every ID B owns, read as the superuser (outside RLS). */
export async function foreignIds(pg: TestPostgres, orgId: OrgId): Promise<ForeignIds> {
  const tables = await tenantTables(pg);
  const byTable = new Map<string, string[]>();
  const rowCounts = new Map<string, number>();
  const all = new Set<string>();
  for (const table of tables) {
    const out = await pg.psql(
      `select row_to_json(t)::text from ${table} t where org_id::text = ${quote(orgId)}`,
    );
    const rows = out.split('\n').filter(Boolean);
    const ids: string[] = [];
    for (const row of rows) {
      const parsed = JSON.parse(row) as Record<string, unknown>;
      if (typeof parsed.id === 'string') ids.push(parsed.id);
      for (const match of row.matchAll(TYPEID)) all.add(match[0]);
    }
    byTable.set(table, ids);
    rowCounts.set(table, rows.length);
  }
  all.add(orgId);
  return {
    byTable,
    rowCounts,
    all,
    first: (table) => {
      const id = byTable.get(table)?.[0];
      if (!id) throw new Error(`The foreign tenant has no rows in ${table}.`);
      return id;
    },
    byPrefix: (prefix) => {
      const rows = [...byTable.values()].flat();
      const ordered = [...new Set([...rows, ...all])];
      return ordered.filter((id) => all.has(id) && id.startsWith(`${prefix}_`));
    },
  };
}

/** A fingerprint of every row the organisation owns, per table (superuser, outside RLS). */
export async function tenantDigest(pg: TestPostgres, orgId: OrgId): Promise<Map<string, string>> {
  const tables = await tenantTables(pg);
  const query = tables
    .map(
      (table) =>
        `select ${quote(table)} || '=' || count(*) || ':' || md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from ${table} t where org_id::text = ${quote(orgId)}`,
    )
    .join(' union all ');
  const out = await pg.psql(query);
  return new Map(
    out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)] as const;
      }),
  );
}

/**
 * The foreign IDs that appear in `value` (serialised), other than those the caller passed in.
 * An isolation failure shows up as B's IDs in A's results.
 */
export function leakedIds(value: unknown, foreign: ForeignIds, passed: readonly unknown[] = []) {
  let text: string;
  try {
    text = JSON.stringify(value) ?? '';
  } catch {
    text = String(value);
  }
  const allowed = new Set(JSON.stringify(passed).match(TYPEID) ?? []);
  return [...new Set(text.match(TYPEID) ?? [])].filter(
    (id) => foreign.all.has(id) && !allowed.has(id),
  );
}
