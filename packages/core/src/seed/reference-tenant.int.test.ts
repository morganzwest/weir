// `pnpm db:seed` (D-102, D-111, D-136): the reference tenant with the prototype's organisation,
// members, workspaces, connections, keys, contracts, agents, knowledge, channels and published flows
// (approval and wait steps included), built through the real services and safe to run twice.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ConnectionId,
  closeDatabase,
  configureDatabase,
  connections,
  flows,
  flowVersions,
  newId,
  providerCredentials,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateApiKey } from '../api-keys/authenticate';
import { signWebhookBody } from '../channels/signature';
import { authenticateWebhookDelivery } from '../channels/webchat';
import { publishFlow, saveFlowDraft } from '../flows/manage';
import { SEED_REPAIR_NOTE } from '../flows/seed';
import { disconnectProvider } from '../providers/manage';
import {
  DEMO_STUB_CONNECTION,
  type DemoFlowFile,
  REFERENCE_TENANT,
  type ReferenceTenant,
  seedReferenceTenant,
} from './reference-tenant';
import { parseTrafficCredentials } from './traffic-credentials';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'knowledge', 'fixtures');
const knowledgeFile = (path: string) => new Uint8Array(readFileSync(join(FIXTURES, path)));
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const hashPassword = async (password: string) => `test-hash:${password.length}`;
// Demo keys for the fake providers (D-126): the seed tests and seals them like the console does.
const providerKeys = {
  anthropic: 'sk-weir-fake-anthropic-demo-key',
  openai: 'sk-weir-fake-openai-demo-key',
  google: 'sk-weir-fake-google-demo-key',
} as const;
const providers = { keys: providerKeys, keyTesters: scriptedProviders().adapters };

const demoFlow = (connectionId: ConnectionId): DemoFlowFile => ({
  name: 'Demo: booking sync',
  description: 'Phase 2 demo flow from JSON.',
  note: 'Demo flow',
  definition: {
    schemaVersion: 1,
    trigger: { kind: 'event', name: 'demo.booking.received' },
    settings: { retries: 3, timeoutMinutes: 30, concurrency: 5, idempotency: '{{ event.id }}' },
    nodes: [
      {
        id: 'n1',
        type: 'trigger',
        name: 'When demo.booking.received',
        x: 400,
        y: 40,
        cfg: { kind: 'event', name: 'demo.booking.received' },
      },
      {
        id: 'n2',
        type: 'http',
        name: 'Send to channel manager',
        x: 400,
        y: 180,
        cfg: {
          method: 'POST',
          url: 'https://stub.weir.test:8443/v1/bookings',
          connectionId,
          headers: { 'Content-Type': 'application/json' },
          body: '{"reservationId":"{{ event.data.reservationId }}"}',
        },
      },
    ],
    edges: [{ id: 'e_n1_n2_out', from: 'n1', to: 'n2', port: 'out' }],
  },
});

describe('reference tenant seed', () => {
  let pg: TestPostgres;
  let first: ReferenceTenant;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    first = await seedReferenceTenant({
      ownerPassword: 'correct horse battery staple',
      hashPassword,
      vault,
      demo: { baseUrl: 'https://stub.weir.test:8443', flows: (id) => [demoFlow(id)] },
      knowledgeFile,
      providers,
      traffic: { current: null },
      sealTwoFactor: async (plain) => `sealed:${plain.length}`,
    });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  const tenantOf = (seed: ReferenceTenant): TenantCtx => ({
    orgId: seed.orgId,
    workspaceIds: Object.values(seed.workspaces),
    userId: seed.ownerId,
    actor: { kind: 'user', id: seed.ownerId, label: 'Morgan West' },
  });

  it('seeds the prototype billing, member activity and a connected PMS connection (D-200)', async () => {
    const tenant = tenantOf(first);
    const seen = await withTenant(tenant, async (tx) => ({
      usage: await tx.select().from(schema.usageCounters),
      invoices: await tx
        .select({
          number: schema.invoices.number,
          amountPence: schema.invoices.amountPence,
          status: schema.invoices.status,
        })
        .from(schema.invoices),
      totp: await tx
        .select({ email: schema.users.email })
        .from(schema.users)
        .where(eq(schema.users.twoFactorEnabled, true)),
      secrets: await tx.select({ secret: schema.twoFactors.secret }).from(schema.twoFactors),
      sessions: await tx
        .select({ email: schema.users.email, expiresAt: schema.sessions.expiresAt })
        .from(schema.sessions)
        .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId)),
      mcp: await tx.select().from(schema.mcpConnections),
    }));
    expect(seen.usage).toHaveLength(1);
    expect(seen.usage[0]).toMatchObject({ events: 48_210, runs: 12_904, steps: 96_330 });
    expect(seen.invoices.sort((a, b) => a.number.localeCompare(b.number))).toEqual([
      { number: 'INV-2026-009', amountPence: 150_510, status: 'paid' },
      { number: 'INV-2026-010', amountPence: 162_240, status: 'paid' },
      { number: 'INV-2026-011', amountPence: 184_000, status: 'paid' },
    ]);
    expect(seen.totp.map((u) => u.email).sort()).toEqual([
      'priya.shah@nqg.example',
      'sam.okafor@nqg.example',
    ]);
    // Only the sealed form is stored.
    expect(seen.secrets.every((row) => row.secret === 'sealed:32')).toBe(true);
    expect(seen.sessions.map((row) => row.email).sort()).toEqual([
      'lena.madsen@nqg.example',
      'priya.shah@nqg.example',
      'sam.okafor@nqg.example',
      'tom.hughes@nqg.example',
    ]);
    expect(seen.sessions.every((row) => row.expiresAt.getTime() < Date.now())).toBe(true);
    expect(seen.mcp[0]).toMatchObject({
      status: 'connected',
      serverName: 'Stub PMS',
      serverVersion: '1.0.0',
    });
    expect(seen.mcp[0]?.lastTestedAt).not.toBeNull();
  });

  it('creates the prototype organisation with a verified owner and three workspaces', async () => {
    expect(first.created).toBe(true);
    expect(first.slug).toBe('nqg');
    expect(first.ownerEmail).toBe('morgan.west@nqg.example');
    const tenant = tenantOf(first);
    const { org, user, workspaces, member } = await withTenant(tenant, async (tx) => ({
      org: (
        await tx.select().from(schema.organisations).where(eq(schema.organisations.id, first.orgId))
      )[0],
      user: (await tx.select().from(schema.users).where(eq(schema.users.id, first.ownerId)))[0],
      workspaces: await tx.select().from(schema.workspaces),
      member: (
        await tx.select().from(schema.members).where(eq(schema.members.userId, first.ownerId))
      )[0],
    }));
    expect(org).toMatchObject({ name: 'Northquay Group', slug: 'nqg', plan: 'enterprise' });
    expect(org?.primaryWorkspaceId).toBe(first.workspaces.arvel);
    expect(user?.emailVerified).toBe(true);
    expect(member).toMatchObject({ role: 'owner', status: 'active' });
    expect(workspaces.map((w) => [w.name, w.description]).sort()).toEqual(
      Object.values(REFERENCE_TENANT.workspaces)
        .map((w) => [w.name, w.description])
        .sort(),
    );
    for (const workspaceId of Object.values(first.workspaces)) {
      const result = await verify(tenant, workspaceId);
      expect(result.ok).toBe(true);
    }
  });

  it('stores the connections sealed and publishes every active prototype flow once', async () => {
    const tenant = tenantOf(first);
    const rows = await withTenant(tenant, (tx) => tx.select().from(connections));
    expect(rows.map((r) => r.name).sort()).toEqual(['Demo stub', 'Payments', 'SMS gateway']);
    for (const row of rows) {
      expect(row.workspaceId).toBe(first.workspaces.arvel);
      expect(row.configEnc.startsWith('cv1.')).toBe(true);
      expect(row.configEnc).not.toContain('seed_');
      expect(row.headerNames).toEqual(['Authorization']);
    }
    expect(first.connections.demoStub).toBe(rows.find((r) => r.name === DEMO_STUB_CONNECTION)?.id);

    const all = Object.values(first.flows).flat();
    expect(all).toHaveLength(10);
    // D-237: SMS and email steps send only through HubSpot, and the reference tenant has no
    // HubSpot connection, so the two ndk flows that text and email stay drafts until one is made.
    expect(all.filter((f) => f.version === 1)).toHaveLength(7);
    for (const key of ['f_late', 'f_dk_issue', 'f_digest']) {
      expect(all.find((f) => f.key === key)?.version).toBeNull();
    }
    const stored = await withTenant(tenant, (tx) =>
      tx
        .select({ name: flows.name, status: flows.status, workspaceId: flows.workspaceId })
        .from(flows)
        .where(isNull(flows.deletedAt)),
    );
    expect(stored).toHaveLength(11);
    expect(stored.filter((f) => f.status === 'active')).toHaveLength(8);

    // The dispatch flow's HTTP step points at the real SMS gateway connection.
    const dispatch = first.flows.arvel.find((f) => f.key === 'f_dispatch');
    if (!dispatch) throw new Error('f_dispatch was not seeded');
    const [version] = await withTenant(tenant, (tx) =>
      tx
        .select({ definition: flowVersions.definition })
        .from(flowVersions)
        .where(and(eq(flowVersions.flowId, dispatch.flowId), eq(flowVersions.version, 1))),
    );
    expect(JSON.stringify(version?.definition)).toContain(first.connections.smsGateway);
    expect(first.demoFlows).toEqual([
      expect.objectContaining({ key: 'Demo: booking sync', version: 1, created: true }),
    ]);
  });

  it('seeds the prototype contracts and points contract-triggered flows at them (T3.1)', async () => {
    const seeded = Object.values(first.contracts).flat();
    expect(seeded.map((c) => [c.key, c.version])).toEqual([
      ['checkin', 3],
      ['issue', 2],
      ['refund', 1],
      ['amend', 1],
      ['dkIssue', 1],
      ['quote', 1],
    ]);
    const triggers = await withTenant(tenantOf(first), (tx) =>
      tx
        .select({ name: schema.flowTriggers.name, contractId: schema.flowTriggers.contractId })
        .from(schema.flowTriggers)
        .where(eq(schema.flowTriggers.kind, 'contract')),
    );
    const ids = new Set(seeded.map((c) => c.contractId));
    expect(triggers.length).toBeGreaterThan(0);
    for (const trigger of triggers) expect(ids.has(trigger.contractId as never)).toBe(true);
  });

  it('seeds the prototype agents and points agent steps at them (T3.5, D-120)', async () => {
    const seeded = Object.values(first.agents).flat();
    expect(seeded.map((a) => [a.key, a.created])).toEqual([
      ['guest', true],
      ['ops', true],
      ['maint', true],
      ['rev', true],
      ['dk', true],
      ['report', true],
      ['source', true],
    ]);
    const steps = await withTenant(tenantOf(first), (tx) =>
      tx.select({ definition: schema.flowVersions.definition }).from(schema.flowVersions),
    );
    const used = steps.flatMap((v) =>
      ((v.definition as { nodes: { type: string; cfg: { agentId?: string } }[] }).nodes ?? [])
        .filter((n) => n.type === 'agent')
        .map((n) => n.cfg.agentId),
    );
    const ids = new Set<string>(seeded.map((a) => a.agentId));
    expect(used.length).toBeGreaterThan(0);
    for (const id of used) expect(ids.has(id ?? '')).toBe(true);
  });

  it("adds every workspace's knowledge sources, grants them and points knowledge steps at them (T3.6, D-121, D-136)", async () => {
    expect(first.knowledge.map((k) => [k.key, k.created])).toEqual([
      ['handbook', true],
      ['checkin', true],
      ['rules', true],
      ['refund', true],
      ['sla', true],
      ['pms', true],
      ['dk', true],
      ['ngn', true],
    ]);
    const tenant = tenantOf(first);
    const rows = await withTenant(tenant, (tx) =>
      tx
        .select({
          name: schema.knowledgeSources.name,
          docs: schema.knowledgeSources.docCount,
          status: schema.knowledgeSources.status,
          kind: schema.knowledgeSources.kind,
          workspaceId: schema.knowledgeSources.workspaceId,
        })
        .from(schema.knowledgeSources)
        .orderBy(schema.knowledgeSources.name),
    );
    const { arvel, ndk, ngn } = first.workspaces;
    expect(rows).toEqual([
      {
        name: 'Arvel guest handbook',
        docs: 2,
        status: 'indexing',
        kind: 'upload',
        workspaceId: arvel,
      },
      {
        name: 'Cancellation and refund policy',
        docs: 1,
        status: 'indexing',
        kind: 'upload',
        workspaceId: arvel,
      },
      {
        name: 'Check-in and check-out policy',
        docs: 2,
        status: 'indexing',
        kind: 'upload',
        workspaceId: arvel,
      },
      { name: 'House rules', docs: 1, status: 'indexing', kind: 'upload', workspaceId: arvel },
      {
        name: 'Maintenance SLA and contractors',
        docs: 1,
        status: 'indexing',
        kind: 'upload',
        workspaceId: arvel,
      },
      {
        name: 'Nordly Apartments handbook (DA/EN)',
        docs: 1,
        status: 'indexing',
        kind: 'upload',
        workspaceId: ndk,
      },
      // D-22: the live PMS lookup holds no documents.
      {
        name: 'Reservations (live lookup)',
        docs: 0,
        status: 'connected',
        kind: 'live',
        workspaceId: arvel,
      },
      { name: 'Supplier directory', docs: 1, status: 'indexing', kind: 'upload', workspaceId: ngn },
    ]);
    const grants = await withTenant(tenant, (tx) =>
      tx
        .select({ agent: schema.agents.name, source: schema.knowledgeSources.name })
        .from(schema.agentKnowledge)
        .innerJoin(schema.agents, eq(schema.agents.id, schema.agentKnowledge.agentId))
        .innerJoin(
          schema.knowledgeSources,
          eq(schema.knowledgeSources.id, schema.agentKnowledge.sourceId),
        ),
    );
    const of = (agent: string) =>
      grants
        .filter((g) => g.agent === agent)
        .map((g) => g.source)
        .sort();
    expect(of('Guest Experience')).toEqual([
      'Arvel guest handbook',
      'Cancellation and refund policy',
      'Check-in and check-out policy',
      'House rules',
    ]);
    expect(of('Operations Policy')).toEqual(['Check-in and check-out policy']);
    expect(of('Maintenance Coordinator')).toEqual(['Maintenance SLA and contractors']);
    expect(of('Revenue and Billing')).toEqual(['Cancellation and refund policy']);
    expect(of('Guest Experience DK')).toEqual(['Nordly Apartments handbook (DA/EN)']);
    expect(of('Operations Reporter')).toEqual(['Nordly Apartments handbook (DA/EN)']);
    expect(of('Supplier Sourcing')).toEqual(['Supplier directory']);
    const versions = await withTenant(tenant, (tx) =>
      tx.select({ definition: schema.flowVersions.definition }).from(schema.flowVersions),
    );
    const used = versions.flatMap((v) =>
      ((v.definition as { nodes: { type: string; cfg: { sourceIds?: string[] } }[] }).nodes ?? [])
        .filter((n) => n.type === 'knowledge')
        .flatMap((n) => n.cfg.sourceIds ?? []),
    );
    // Every knowledge step now names a real source: no placeholder is left (D-136).
    const seededSources = new Set<string>(first.knowledge.map((k) => k.sourceId));
    expect(used.length).toBeGreaterThan(0);
    for (const id of used) expect(seededSources.has(id)).toBe(true);
    expect(used).toContain(first.knowledge.find((k) => k.key === 'ngn')?.sourceId);
  });

  it('adds the prototype members who can sign in, and the pending invitation (D-136)', async () => {
    expect(first.members.map((m) => [m.key, m.role, m.status, m.created])).toEqual([
      ['priya', 'admin', 'active', true],
      ['tom', 'approver', 'active', true],
      ['sam', 'approver', 'active', true],
      ['lena', 'builder', 'active', true],
      ['daniel', 'viewer', 'invited', true],
    ]);
    const tenant = tenantOf(first);
    const { members, accounts, invitations, entries } = await withTenant(tenant, async (tx) => ({
      members: await tx
        .select({
          role: schema.members.role,
          status: schema.members.status,
          email: schema.users.email,
          verified: schema.users.emailVerified,
        })
        .from(schema.members)
        .innerJoin(schema.users, eq(schema.users.id, schema.members.userId))
        .where(eq(schema.members.orgId, first.orgId)),
      accounts: await tx
        .select({ password: schema.accounts.password })
        .from(schema.accounts)
        .innerJoin(schema.users, eq(schema.users.id, schema.accounts.userId))
        .where(eq(schema.users.email, 'tom.hughes@nqg.example')),
      invitations: await tx
        .select({
          email: schema.invitations.email,
          role: schema.invitations.role,
          status: schema.invitations.status,
        })
        .from(schema.invitations),
      entries: await tx
        .select({ summary: schema.ledgerEntries.summary })
        .from(schema.ledgerEntries)
        .where(eq(schema.ledgerEntries.type, 'member.invited')),
    }));
    expect(members.map((m) => [m.email, m.role, m.status, m.verified]).sort()).toEqual([
      ['lena.madsen@nqg.example', 'builder', 'active', true],
      ['morgan.west@nqg.example', 'owner', 'active', true],
      ['priya.shah@nqg.example', 'admin', 'active', true],
      ['sam.okafor@nqg.example', 'approver', 'active', true],
      ['tom.hughes@nqg.example', 'approver', 'active', true],
    ]);
    // Better Auth's credential account, hashed with the seed password's hasher.
    expect(accounts).toEqual([{ password: 'test-hash:28' }]);
    expect(invitations).toEqual([
      { email: 'daniel.brooks@nqg.example', role: 'viewer', status: 'pending' },
    ]);
    // D-95: no person in a summary.
    expect(entries.map((e) => e.summary).sort()).toEqual([
      'Invitation sent for the viewer role',
      'Member added with the admin role',
      'Member added with the approver role',
      'Member added with the approver role',
      'Member added with the builder role',
    ]);
  });

  it("keeps the prototype's approval steps, SLAs, approvers and guardrails (D-136)", async () => {
    const tenant = tenantOf(first);
    const versions = await withTenant(tenant, (tx) =>
      tx
        .select({ name: flows.name, definition: flowVersions.definition })
        .from(flowVersions)
        .innerJoin(flows, eq(flows.id, flowVersions.flowId)),
    );
    const approvals = versions.flatMap((v) =>
      (
        v.definition as { nodes: { type: string; name: string; cfg: Record<string, unknown> }[] }
      ).nodes
        .filter((n) => n.type === 'approval' || n.type === 'wait')
        .map((n) => [
          v.name,
          n.type,
          n.name,
          n.cfg.role ?? n.cfg.event,
          n.cfg.sla ?? n.cfg.timeout,
        ]),
    );
    expect(approvals.sort()).toEqual([
      ['Early check-in request', 'approval', 'Duty manager sign-off', 'approver', 'PT15M'],
      [
        'Maintenance triage',
        'wait',
        'Await dispatch confirmation',
        'maintenance.dispatch.confirmed',
        'PT30M',
      ],
      ['Refund request', 'approval', 'Finance approval', 'approver', 'PT4H'],
      ['Supplier quote', 'approval', 'Account manager approval', 'approver', 'PT2H'],
    ]);
    const policies = await withTenant(tenant, (tx) => tx.select().from(schema.policies));
    expect(policies).toHaveLength(3);
    for (const policy of policies) {
      // sim-engine §8.8: the same guardrails in every workspace.
      expect(policy).toMatchObject({
        maxHops: 8,
        maxAgents: 4,
        runTokenBudget: 60000,
        idemWindowMin: 60,
        loopDetect: true,
        redactPii: true,
        approvalTier: 'high',
        rateLimit: 600,
      });
    }
  });

  it('creates the Developers keys without keeping a secret, and a web chat channel per guest workspace (D-136)', async () => {
    expect(first.apiKeys.map((k) => [k.name, k.created])).toEqual([
      ['Guest chat widget', true],
      ['PMS webhook relay', true],
      ['Reporting export', true],
      ['Old staging key', true],
    ]);
    const keys = await withTenant(tenantOf(first), (tx) =>
      tx
        .select({
          name: schema.apiKeys.name,
          status: schema.apiKeys.status,
          scopes: schema.apiKeys.scopes,
          workspaceId: schema.apiKeys.workspaceId,
        })
        .from(schema.apiKeys),
    );
    const sample = keys.filter((k) => k.name !== 'Demo traffic');
    expect(sample.map((k) => [k.name, k.status, k.scopes.join(' ')]).sort()).toEqual([
      ['Guest chat widget', 'active', 'events:write'],
      ['Old staging key', 'revoked', 'events:write'],
      ['PMS webhook relay', 'active', 'events:write contracts:call'],
      ['Reporting export', 'active', 'runs:read ledger:read'],
    ]);
    for (const key of sample) expect(key.workspaceId).toBe(first.workspaces.arvel);
    expect(first.webchats.ndk).toMatchObject({
      slug: 'website-chat',
      secret: expect.stringMatching(/^whsec_/),
    });
    expect(first.webchats.arvel.id).toBe(first.webchat.id);
    const hooks = await withTenant(tenantOf(first), (tx) =>
      tx
        .select({ workspaceId: schema.webhooks.workspaceId, channel: schema.webhooks.channel })
        .from(schema.webhooks),
    );
    expect(hooks.map((h) => h.workspaceId).sort()).toEqual(
      [first.workspaces.arvel, first.workspaces.ndk].sort(),
    );
  });

  it('hands the traffic generator working credentials for every workspace (D-136)', async () => {
    const traffic = first.traffic;
    if (!traffic) throw new Error('no traffic credentials');
    expect(traffic.keysCreated).toBe(3);
    const { credentials } = traffic;
    expect(credentials.orgSlug).toBe('nqg');
    for (const key of ['arvel', 'ndk', 'ngn'] as const) {
      const entry = credentials.workspaces[key];
      expect(entry.workspaceId).toBe(first.workspaces[key]);
      const auth = await authenticateApiKey(entry.apiKey, { now: () => new Date() });
      expect(auth.ok && auth.key.workspaceId).toBe(first.workspaces[key]);
      expect(auth.ok && auth.key.scopes).toEqual(['events:write', 'contracts:call']);
    }
    // The web chat secrets are the channels' own: a signed delivery verifies.
    expect(credentials.workspaces.arvel.webchat).toEqual({
      slug: 'website-chat',
      secret: first.webchat.secret,
    });
    expect(credentials.workspaces.ndk.webchat?.secret).toBe(first.webchats.ndk.secret);
    expect(credentials.workspaces.ngn.webchat).toBeNull();
    const body = '{"hello":"world"}';
    const now = new Date();
    const auth = await authenticateWebhookDelivery({
      workspaceId: first.workspaces.ndk,
      slug: 'website-chat',
      header: signWebhookBody(
        credentials.workspaces.ndk.webchat?.secret ?? '',
        body,
        Math.floor(now.getTime() / 1000),
      ),
      rawBody: body,
      now,
      vault,
    });
    expect(auth.kind).toBe('ok');
    // Round trip through the file format.
    expect(parseTrafficCredentials(JSON.stringify(credentials))).toEqual(credentials);
    expect(parseTrafficCredentials('{"version":2}')).toBeNull();
    expect(parseTrafficCredentials('not json')).toBeNull();
  });

  it('connects the model providers the sample agents use with their keys sealed (T3.3, D-126)', async () => {
    expect(first.providers.map((p) => [p.provider, p.created]).sort()).toEqual([
      ['anthropic', true],
      ['google', true],
      ['openai', true],
    ]);
    const rows = await withTenant(tenantOf(first), (tx) => tx.select().from(providerCredentials));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const key = providerKeys[row.provider as keyof typeof providerKeys];
      expect(row.status).toBe('connected');
      expect(row.keyHint).toBe(`${key.slice(0, 6)}…${key.slice(-4)}`);
      expect(row.encryptedKey).toMatch(/^cv[12]\./);
      expect(row.encryptedKey).not.toContain(key);
      expect(row.encryptedKey).not.toContain(Buffer.from(key).toString('base64url'));
      expect(row.connectedBy).toBe(first.ownerId);
    }
    // The seed's result (printed by `pnpm db:seed`) never carries a key.
    expect(JSON.stringify(first)).not.toContain('sk-weir-fake');
  });

  it('can run again without creating or changing anything', async () => {
    const again = await seedReferenceTenant({
      ownerPassword: 'correct horse battery staple',
      hashPassword,
      vault,
      demo: { baseUrl: 'https://stub.weir.test:8443', flows: (id) => [demoFlow(id)] },
      knowledgeFile,
      providers,
      traffic: { current: first.traffic?.credentials ?? null },
    });
    expect(again.created).toBe(false);
    expect(again.members.every((m) => !m.created)).toBe(true);
    expect(again.apiKeys.every((k) => !k.created)).toBe(true);
    // Credentials that still work are kept; nothing is minted again.
    expect(again.traffic).toEqual({ credentials: first.traffic?.credentials, keysCreated: 0 });
    expect(again.webchats.ndk).toEqual({ ...first.webchats.ndk, secret: null });
    expect(again.providers.every((p) => !p.created)).toBe(true);
    expect(again.orgId).toBe(first.orgId);
    expect(again.workspaces).toEqual(first.workspaces);
    expect(again.connections).toEqual(first.connections);
    expect(
      Object.values(again.flows)
        .flat()
        .every((f) => !f.created),
    ).toBe(true);
    expect(again.demoFlows.every((f) => !f.created)).toBe(true);
    // The web chat channel (T3.10, D-124): its secret is shown on the first run only.
    expect(first.webchat).toMatchObject({
      slug: 'website-chat',
      secret: expect.stringMatching(/^whsec_/),
    });
    expect(again.webchat).toEqual({ ...first.webchat, secret: null });
    expect(again.knowledge.every((k) => !k.created)).toBe(true);
    expect(
      Object.values(again.agents)
        .flat()
        .every((a) => !a.created),
    ).toBe(true);
    const counts = await withTenant(tenantOf(first), async (tx) => ({
      flows: (await tx.select({ id: flows.id }).from(flows)).length,
      connections: (await tx.select({ id: connections.id }).from(connections)).length,
      workspaces: (await tx.select({ id: schema.workspaces.id }).from(schema.workspaces)).length,
      knowledge: (await tx.select({ id: schema.knowledgeSources.id }).from(schema.knowledgeSources))
        .length,
      members: (await tx.select({ id: schema.members.id }).from(schema.members)).length,
      invitations: (await tx.select({ id: schema.invitations.id }).from(schema.invitations)).length,
      keys: (await tx.select({ id: schema.apiKeys.id }).from(schema.apiKeys)).length,
      webhooks: (await tx.select({ id: schema.webhooks.id }).from(schema.webhooks)).length,
    }));
    expect(counts).toEqual({
      flows: 11,
      connections: 3,
      workspaces: 3,
      knowledge: 8,
      members: 5,
      invitations: 1,
      keys: 7,
      webhooks: 2,
    });
  });

  it('replaces lost traffic credentials, repairs placeholder references and resumes agents a reconnect left paused (D-136)', async () => {
    const tenant = tenantOf(first);
    const quote = first.flows.ngn.find((f) => f.key === 'f_quote');
    if (!quote) throw new Error('f_quote was not seeded');
    // A tenant seeded before T4.6: the quote flow's knowledge step names a placeholder source.
    const placeholder = newId('ks');
    const [flow] = await withTenant(tenant, (tx) =>
      tx
        .select({ draft: flows.draft, revision: flows.draftRevision })
        .from(flows)
        .where(eq(flows.id, quote.flowId)),
    );
    if (!flow) throw new Error('no flow');
    const stale = JSON.parse(
      JSON.stringify(flow.draft).replaceAll(
        first.knowledge.find((k) => k.key === 'ngn')?.sourceId ?? '',
        placeholder,
      ),
    );
    const actor = { tenant, role: 'owner' };
    const saved = await saveFlowDraft(actor, first.workspaces.ngn, quote.flowId, {
      expectedRevision: flow.revision,
      draft: stale,
    });
    await publishFlow(actor, first.workspaces.ngn, quote.flowId, {
      expectedRevision: saved.draftRevision,
      note: 'Before T4.6',
    });
    // Providers disconnected (their agents paused, D-117), and the credentials file lost.
    await disconnectProvider(actor, 'anthropic');
    const paused = await withTenant(tenant, (tx) =>
      tx
        .select({ name: schema.agents.name })
        .from(schema.agents)
        .where(eq(schema.agents.status, 'paused')),
    );
    expect(paused.map((a) => a.name).sort()).toEqual([
      'Guest Experience',
      'Revenue and Billing',
      'Supplier Sourcing',
    ]);

    const again = await seedReferenceTenant({
      ownerPassword: 'correct horse battery staple',
      hashPassword,
      vault,
      knowledgeFile,
      providers,
      traffic: { current: null },
    });
    expect(again.providers.find((p) => p.provider === 'anthropic')?.created).toBe(true);
    const statuses = await withTenant(tenant, (tx) =>
      tx.select({ name: schema.agents.name, status: schema.agents.status }).from(schema.agents),
    );
    expect(statuses.filter((a) => a.status !== 'active')).toEqual([]);

    const repaired = again.flows.ngn.find((f) => f.key === 'f_quote');
    expect(repaired).toMatchObject({ repaired: true, created: false, version: 3 });
    expect(
      Object.values(again.flows)
        .flat()
        .filter((f) => f.repaired),
    ).toHaveLength(1);
    const [live] = await withTenant(tenant, (tx) =>
      tx
        .select({ definition: flowVersions.definition, note: flowVersions.note })
        .from(flowVersions)
        .where(and(eq(flowVersions.flowId, quote.flowId), eq(flowVersions.version, 3))),
    );
    expect(JSON.stringify(live?.definition)).not.toContain(placeholder);
    expect(live?.note).toBe(SEED_REPAIR_NOTE);

    // New keys replace the lost ones; the old "Demo traffic" keys are revoked.
    expect(again.traffic?.keysCreated).toBe(3);
    const keys = await withTenant(tenant, (tx) =>
      tx
        .select({ status: schema.apiKeys.status })
        .from(schema.apiKeys)
        .where(eq(schema.apiKeys.name, 'Demo traffic')),
    );
    expect(keys.map((k) => k.status).sort()).toEqual([
      'active',
      'active',
      'active',
      'revoked',
      'revoked',
      'revoked',
    ]);
    const old = await authenticateApiKey(first.traffic?.credentials.workspaces.arvel.apiKey ?? '', {
      now: () => new Date(),
    });
    expect(old).toEqual({ ok: false, reason: 'revoked' });
  });

  it('refuses an owner email that belongs to someone outside the organisation', async () => {
    await withTenant(tenantOf(first), (tx) =>
      tx
        .update(schema.organisations)
        .set({ name: 'Renamed Group' })
        .where(eq(schema.organisations.id, first.orgId)),
    );
    await expect(
      seedReferenceTenant({ ownerPassword: 'correct horse battery staple', hashPassword, vault }),
    ).rejects.toThrow(/already has an account outside Northquay Group/);
  });
});
