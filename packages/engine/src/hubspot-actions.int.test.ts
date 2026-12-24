// HubSpot CRM actions as connector tools (D-243) against the real migrations: an action turned on
// in @weir/core is found behind its contract and run by the `mcp` step with the side-effect key,
// so a retried create finds what the first attempt made; test runs do not call HubSpot; the
// workspace approval tier applies; an expired OAuth token is renewed on the way (D-242).
// HubSpot is a fake behind an injected fetch.

import { randomBytes } from 'node:crypto';
import {
  createHubspotConnection,
  type IntegrationActor,
  signUpOwner,
  updateHubspotAction,
} from '@weir/core';
import {
  closeDatabase,
  configureDatabase,
  type HubspotConnectionId,
  hubspotConnections,
  hubspotCredentialStore,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import type { FetchLike } from '@weir/integrations';
import {
  type FlowNodeOf,
  hubspotActionInputSchema,
  hubspotRefreshTokenPurpose,
  hubspotTokenPurpose,
  signUpSchema,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storedConnectorTools } from './connectors/mcp-tools';
import { createMcpHandler } from './handlers/mcp';
import { runContext, stepDeps } from './test/handler-context';

const { policies } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const TOKEN = 'pat-eu1-0000-crm-actions';
const NOW = new Date('2026-12-08T10:00:00.000Z');

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** HubSpot's account, OAuth and contacts APIs in memory. */
function fakeHubspot() {
  const state = {
    access: new Set<string>([TOKEN]),
    contacts: new Map<string, Record<string, string>>(),
    creates: 0,
    refreshes: 0,
  };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname;
    if (path === '/oauth/2026-03/token') {
      const form = new URLSearchParams(String(init.body ?? ''));
      state.refreshes += 1;
      if (form.get('refresh_token') !== 'refresh-1') return json(400, {});
      state.access.add('access-2');
      return json(200, { access_token: 'access-2', refresh_token: 'refresh-1', expires_in: 1800 });
    }
    const bearer = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
    if (!state.access.has(bearer)) return json(401, {});
    if (path === '/account-info/v3/details') {
      return json(200, { portalId: 20000002, uiDomain: 'app-eu1.hubspot.com' });
    }
    if (path === '/crm/v3/owners') {
      return json(200, { results: [{ userId: 900, firstName: 'Guest', lastName: 'Team' }] });
    }
    if (path.startsWith('/conversations/')) return json(200, { results: [] });
    const one = /^\/crm\/v3\/objects\/contacts\/([^/]+)$/.exec(path);
    if (one?.[1]) {
      const email = decodeURIComponent(one[1]);
      const found = [...state.contacts].find(([, p]) => p.email === email);
      return found ? json(200, { id: found[0] }) : json(404, {});
    }
    if (init.method === 'POST' && path === '/crm/v3/objects/contacts') {
      const body = JSON.parse(String(init.body)) as { properties: Record<string, string> };
      state.creates += 1;
      const id = String(500 + state.creates);
      state.contacts.set(id, body.properties);
      // The answer is lost the first time: the step fails after HubSpot created the contact.
      return state.creates === 1 ? json(503, {}) : json(201, { id });
    }
    return json(404, {});
  };
  return { state, fetch };
}

let pg: TestPostgres;
let actor: IntegrationActor;
let tenant: TenantCtx;
let connectionId: HubspotConnectionId;
const hub = fakeHubspot();
const tools = storedConnectorTools({ vault, hubspot: { oauth: null, fetch: hub.fetch } });

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: 'owner@hubspot-actions.example',
      password: 'correct horse battery staple',
      organisationName: 'Arvel CRM',
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  tenant = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  actor = { tenant, role: 'owner' };
  const connection = await createHubspotConnection(
    actor,
    created.workspaceId,
    { token: TOKEN, replyAs: 'A-900', allInboxes: true },
    { vault, fetch: hub.fetch, now: () => NOW },
  );
  connectionId = connection.id as HubspotConnectionId;
  await updateHubspotAction(actor, created.workspaceId, connectionId, 'create_contact', {
    enabled: true,
  });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const workspaceId = () => tenant.workspaceIds[0] as string;

function contactStep(): FlowNodeOf<'mcp'> {
  return {
    id: 'n4',
    type: 'mcp',
    name: 'Add the guest to HubSpot',
    x: 0,
    y: 0,
    cfg: {
      contract: 'hubspot.create_contact',
      args: { email: '{{ event.data.email }}', firstName: '{{ event.data.name }}' },
      inputSchema: hubspotActionInputSchema('hubspot', 'create_contact') as never,
    },
  } as FlowNodeOf<'mcp'>;
}

function contextOf(test = false) {
  const base = runContext({ data: { email: 'sam@weir.example', name: 'Sam' }, test });
  return {
    ...base,
    run: { ...base.run, orgId: tenant.orgId, workspaceId: workspaceId() as never },
  };
}

describe('HubSpot CRM actions in the engine (D-243)', () => {
  it('resolves an action that is on behind its contract, below the approval tier', async () => {
    const tool = await tools.resolve(
      { orgId: tenant.orgId, workspaceId: workspaceId() as never },
      'hubspot.create_contact',
    );
    expect(tool).toMatchObject({
      kind: 'hubspot',
      action: 'create_contact',
      connectionId,
      contractName: 'hubspot.create_contact',
      needsApproval: false,
      annotations: { readOnlyHint: false, idempotentHint: true },
    });
    expect(
      await tools.resolve(
        { orgId: tenant.orgId, workspaceId: workspaceId() as never },
        'hubspot.add_note',
      ),
    ).toBeNull();
  });

  it('does not call HubSpot in a test run', async () => {
    const handler = createMcpHandler({ tools });
    const outcome = await handler.run(contactStep(), contextOf(true), stepDeps());
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: { dryRun: true, contract: 'hubspot.create_contact' },
    });
    expect(hub.state.creates).toBe(0);
  });

  it('creates once across a retry whose first answer was lost', async () => {
    const handler = createMcpHandler({ tools });
    const context = contextOf();
    const first = await handler.run(
      contactStep(),
      context,
      stepDeps({ idempotencyKey: `${context.run.id}:n4:1`, attempt: 1 }),
    );
    expect(first).toMatchObject({ kind: 'failed', retryable: true });
    if (first.kind === 'failed') expect(first.error).not.toContain('sam@weir.example');
    const retry = await handler.run(
      contactStep(),
      context,
      stepDeps({ idempotencyKey: `${context.run.id}:n4:2`, attempt: 2 }),
    );
    expect(retry).toMatchObject({
      kind: 'completed',
      output: {
        id: '501',
        created: false,
        url: 'https://app-eu1.hubspot.com/contacts/20000002/record/0-1/501',
      },
    });
    expect(hub.state.creates).toBe(1);
  });

  it('needs approval at or above the workspace tier', async () => {
    await updateHubspotAction(actor, workspaceId() as never, connectionId, 'create_contact', {
      riskOverride: 'high',
    });
    const tool = await tools.resolve(
      { orgId: tenant.orgId, workspaceId: workspaceId() as never },
      'hubspot.create_contact',
    );
    expect(tool?.needsApproval).toBe(true);
    await withTenant(tenant, (tx) =>
      tx
        .update(policies)
        .set({ approvalTier: 'medium' })
        .where(eq(policies.workspaceId, workspaceId() as never)),
    );
    await updateHubspotAction(actor, workspaceId() as never, connectionId, 'create_contact', {
      riskOverride: null,
    });
    const medium = await tools.resolve(
      { orgId: tenant.orgId, workspaceId: workspaceId() as never },
      'hubspot.create_contact',
    );
    expect(medium?.needsApproval).toBe(true);
  });

  it('renews an expired OAuth token on the way and keeps the new one (D-242)', async () => {
    const seal = (purpose: string, value: string) =>
      vault.encrypt({ orgId: tenant.orgId, purpose }, value);
    await withTenant(tenant, async (tx) =>
      tx
        .update(hubspotConnections)
        .set({
          authKind: 'oauth',
          tokenEnc: await seal(hubspotTokenPurpose(connectionId), 'access-1'),
          refreshTokenEnc: await seal(hubspotRefreshTokenPurpose(connectionId), 'refresh-1'),
          tokenExpiresAt: new Date(NOW.getTime() - 60_000).toISOString(),
        })
        .where(eq(hubspotConnections.id, connectionId)),
    );
    const oauthTools = storedConnectorTools({
      vault,
      hubspot: { oauth: { clientId: 'client-1', clientSecret: 'secret-1' }, fetch: hub.fetch },
    });
    const handler = createMcpHandler({ tools: oauthTools });
    const outcome = await handler.run(
      contactStep(),
      contextOf(),
      stepDeps({
        clock: { now: () => NOW },
        idempotencyKey: 'run_01h455vb4pex5vsknk084sn02q:n9:1',
      }),
    );
    expect(outcome).toMatchObject({ kind: 'completed', output: { id: '501', created: false } });
    expect(hub.state.refreshes).toBe(1);
    expect(
      await hubspotCredentialStore(vault).load({
        orgId: tenant.orgId,
        workspaceId: workspaceId(),
        connectionId,
      }),
    ).toMatchObject({ accessToken: 'access-2', expiresAt: NOW.getTime() + 1_800_000 });
  });
});
