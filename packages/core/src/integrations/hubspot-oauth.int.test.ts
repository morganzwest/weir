// "Connect with HubSpot" (D-242) and HubSpot CRM actions as connector contracts (D-243) against
// the real migrations and roles: the sign-in's state is bound to the session, user and workspace;
// tokens are sealed, renewed by the poller before they expire and revoked on disconnect; actions
// become connector contracts the builder and agents can use. HubSpot is a fake behind an
// injected fetch; nothing leaves the machine.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  contracts,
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
  Forbidden,
  HUBSPOT_ACTION_COPY,
  INTEGRATION_COPY,
  NotFound,
  signUpSchema,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listConnectorTools } from '../connectors/query';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  createHubspotConnection,
  deleteHubspotConnection,
  type IntegrationActor,
  listHubspotConnections,
  pollHubspotConnection,
  updateHubspotConnection,
} from './hubspot';
import { updateHubspotAction } from './hubspot-actions';
import {
  finishHubspotInstall,
  hubspotInstallConfigFromEnv,
  hubspotInstallRoute,
  startHubspotInstall,
} from './hubspot-oauth';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const PRIVATE_TOKEN = 'pat-eu1-0000-oauth-test';
/** A private app token of another HubSpot account. */
const SECOND_TOKEN = 'pat-eu1-0000-second-account';
const PORTAL = '20000002';
const SESSION = 'session-1';
const T0 = new Date('2026-12-08T10:00:00.000Z');
const plus = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const CONFIG = {
  client: { clientId: 'client-1', clientSecret: 'secret-1' },
  redirectUri: 'https://app.weir.example/api/integrations/hubspot/callback',
};
const GRANTED = ['conversations.read', 'conversations.write', 'oauth', 'tickets'];

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `hubspot-oauth${counter}@weir.example`,
      password: 'correct horse battery staple',
      organisationName: `HubSpot OAuth ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): IntegrationActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}
const tenantOf = (created: SignUpCreated): TenantCtx => actorOf(created).tenant;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** HubSpot's OAuth and help desk APIs in memory. */
function fakeHubspot() {
  const state = {
    access: new Set<string>([PRIVATE_TOKEN, SECOND_TOKEN]),
    refresh: new Set<string>(),
    issued: 0,
    revoked: [] as string[],
    refreshes: 0,
  };
  const issue = () => {
    state.issued += 1;
    const token = `access-${state.issued}`;
    state.access.add(token);
    return token;
  };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname;
    if (path.startsWith('/oauth/2026-03/token')) {
      const form = new URLSearchParams(String(init.body ?? ''));
      if (form.get('client_secret') !== 'secret-1') return json(401, {});
      if (path.endsWith('/introspect')) {
        return json(200, {
          active: state.access.has(form.get('token') ?? ''),
          hub_id: Number(PORTAL),
          user_id: 12,
          hub_domain: 'app-eu1.hubspot.com',
          scopes: GRANTED,
        });
      }
      if (path.endsWith('/revoke')) {
        state.revoked.push(form.get('token') ?? '');
        state.refresh.delete(form.get('token') ?? '');
        return json(200, {});
      }
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== 'code-1' || form.get('redirect_uri') !== CONFIG.redirectUri) {
          return json(400, { status: 'BAD_AUTH_CODE' });
        }
        state.refresh.add('refresh-1');
        return json(200, { access_token: issue(), refresh_token: 'refresh-1', expires_in: 1800 });
      }
      if (form.get('grant_type') === 'refresh_token') {
        state.refreshes += 1;
        if (!state.refresh.has(form.get('refresh_token') ?? '')) {
          return json(400, { status: 'BAD_REFRESH_TOKEN' });
        }
        return json(200, { access_token: issue(), refresh_token: 'refresh-1', expires_in: 1800 });
      }
      return json(400, {});
    }
    const bearer = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? '';
    if (!state.access.has(bearer)) return json(401, {});
    if (path === '/account-info/v3/details') {
      return json(200, {
        portalId: bearer === SECOND_TOKEN ? 999 : Number(PORTAL),
        uiDomain: 'app-eu1.hubspot.com',
      });
    }
    if (path === '/crm/v3/owners') {
      return json(200, {
        results: [
          { userId: 900, firstName: 'Guest', lastName: 'Team' },
          { userId: 12, firstName: 'Alex', lastName: 'Bell' },
        ],
      });
    }
    if (path === '/conversations/v3/conversations/inboxes') {
      return json(200, { results: [{ id: '7', name: 'Guest chat' }] });
    }
    if (
      path === '/conversations/v3/conversations/channel-accounts' ||
      path === '/conversations/v3/conversations/threads' ||
      path === '/conversations/v3/conversations/channels'
    ) {
      return json(200, { results: [] });
    }
    if (path === '/crm/v3/objects/tickets/search') return json(200, { results: [] });
    return json(404, {});
  };
  return { state, fetch };
}

/** Starts a sign-in and returns what the callback gets back. */
async function begin(created: SignUpCreated, now = T0) {
  const started = await startHubspotInstall(
    actorOf(created),
    created.workspaceId,
    { sessionId: SESSION, route: { org: 'acme', ws: created.workspaceId } },
    { vault, config: CONFIG, now: () => now },
  );
  const url = new URL(started.url);
  return { started, url, state: url.searchParams.get('state') ?? '' };
}

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('Connect with HubSpot (D-242)', () => {
  it('reads the app and the callback URL from the environment', () => {
    expect(hubspotInstallConfigFromEnv({})).toBeNull();
    expect(
      hubspotInstallConfigFromEnv({
        WEIR_HUBSPOT_CLIENT_ID: 'id',
        WEIR_HUBSPOT_CLIENT_SECRET: 'secret',
      }),
    ).toBeNull();
    expect(
      hubspotInstallConfigFromEnv({
        WEIR_HUBSPOT_CLIENT_ID: 'id',
        WEIR_HUBSPOT_CLIENT_SECRET: 'secret',
        BETTER_AUTH_URL: 'https://app.weir.example/',
      }),
    ).toEqual({
      client: { clientId: 'id', clientSecret: 'secret' },
      redirectUri: 'https://app.weir.example/api/integrations/hubspot/callback',
    });
  });

  it('connects an account with sealed tokens, the installer as reply-as and every inbox', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const { started, url, state } = await begin(acme);
    expect(url.origin + url.pathname).toBe('https://app.hubspot.com/oauth/authorize');
    expect(url.searchParams.get('scope')?.split(' ')).toEqual([
      'oauth',
      'conversations.read',
      'conversations.write',
      'crm.objects.tickets.read',
      'crm.objects.contacts.read',
      'crm.objects.owners.read',
    ]);
    expect(url.searchParams.get('optional_scopes')).toContain('crm.objects.contacts.write');
    expect(hubspotInstallRoute(started.cookie)).toEqual({ org: 'acme', ws: acme.workspaceId });
    expect(started.cookie).not.toContain(state);

    const result = await finishHubspotInstall(
      actorOf(acme),
      acme.workspaceId,
      { cookie: started.cookie, state, code: 'code-1', error: null, sessionId: SESSION },
      { vault, config: CONFIG, fetch: hub.fetch, now: () => T0 },
    );
    if (!result.ok) throw new Error(`install failed: ${result.reason}`);
    expect(result.created).toBe(true);
    expect(result.connection).toMatchObject({
      name: `HubSpot ${PORTAL}`,
      authKind: 'oauth',
      scopes: GRANTED,
      portalId: PORTAL,
      replyAs: 'A-12',
      replyAsName: 'Alex Bell',
      // D-356: an install reads no inbox and raises no ticket events until set-up is finished.
      inboxIds: [],
      allInboxes: false,
      tickets: false,
      status: 'active',
      actionPrefix: null,
    });
    // OAuth connections know what HubSpot granted: contacts were not.
    expect(result.connection.actions.find((a) => a.name === 'create_contact')).toMatchObject({
      enabled: false,
      missingScopes: ['crm.objects.contacts.write'],
    });

    const id = result.connection.id as HubspotConnectionId;
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(hubspotConnections).where(eq(hubspotConnections.id, id)),
    );
    expect(row?.tokenEnc).toMatch(/^cv1\./);
    expect(row?.refreshTokenEnc).toMatch(/^cv1\./);
    expect(row?.tokenExpiresAt).toBe(plus(30).toISOString());
    expect(JSON.stringify(row)).not.toContain('access-1');
    expect(JSON.stringify(row)).not.toContain('refresh-1');
    expect(
      await hubspotCredentialStore(vault).load({
        orgId: acme.orgId,
        workspaceId: acme.workspaceId,
        connectionId: id,
      }),
    ).toEqual({
      kind: 'oauth',
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: plus(30).getTime(),
    });
    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.type, 'integration.connected')),
    );
    expect(entries[0]?.payload).toMatchObject({ authKind: 'oauth', inboxes: 0, tickets: false });
    expect(JSON.stringify(entries)).not.toMatch(/access-1|refresh-1|secret-1/);
  });

  it('refuses a sign-in started elsewhere, by someone else, too long ago, or not allowed', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const { started, state } = await begin(acme);
    const finish = (
      patch: Partial<{ state: string; sessionId: string; error: string | null }> = {},
      options: { now?: Date; actor?: IntegrationActor } = {},
    ) =>
      finishHubspotInstall(
        options.actor ?? actorOf(acme),
        acme.workspaceId,
        {
          cookie: started.cookie,
          state,
          code: 'code-1',
          error: null,
          sessionId: SESSION,
          ...patch,
        },
        { vault, config: CONFIG, fetch: hub.fetch, now: () => options.now ?? T0 },
      );
    expect(await finish({ state: 'x'.repeat(43) })).toEqual({ ok: false, reason: 'expired' });
    expect(await finish({ sessionId: 'session-2' })).toEqual({ ok: false, reason: 'expired' });
    expect(await finish({}, { now: plus(11) })).toEqual({ ok: false, reason: 'expired' });
    expect(await finish({ error: 'access_denied' })).toEqual({ ok: false, reason: 'denied' });
    // Another organisation's actor cannot open this organisation's state.
    const bravo = await signUp();
    expect(
      await finishHubspotInstall(
        actorOf(bravo),
        bravo.workspaceId,
        { cookie: started.cookie, state, code: 'code-1', error: null, sessionId: SESSION },
        { vault, config: CONFIG, fetch: hub.fetch, now: () => T0 },
      ),
    ).toEqual({ ok: false, reason: 'expired' });
    await expect(finish({}, { actor: actorOf(acme, 'builder') })).rejects.toBeInstanceOf(Forbidden);
    await expect(
      startHubspotInstall(
        actorOf(acme, 'builder'),
        acme.workspaceId,
        { sessionId: SESSION, route: { org: 'acme', ws: acme.workspaceId } },
        { vault, config: CONFIG },
      ),
    ).rejects.toBeInstanceOf(Forbidden);
    // A code HubSpot refuses.
    expect(
      await finishHubspotInstall(
        actorOf(acme),
        acme.workspaceId,
        { cookie: started.cookie, state, code: 'code-2', error: null, sessionId: SESSION },
        { vault, config: CONFIG, fetch: hub.fetch, now: () => T0 },
      ),
    ).toEqual({ ok: false, reason: 'failed' });
    expect(await listHubspotConnections(actorOf(acme), acme.workspaceId)).toEqual([]);
  });

  it('moves a private app connection to OAuth, and back when a token is pasted', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const deps = { vault, fetch: hub.fetch, now: () => T0, oauth: CONFIG.client };
    const existing = await createHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      { name: 'Guest help desk', token: PRIVATE_TOKEN, replyAs: 'A-900', inboxIds: ['7'] },
      deps,
    );
    expect(existing).toMatchObject({ authKind: 'private_app', scopes: [] });
    const { started, state } = await begin(acme);
    const result = await finishHubspotInstall(
      actorOf(acme),
      acme.workspaceId,
      { cookie: started.cookie, state, code: 'code-1', error: null, sessionId: SESSION },
      { vault, config: CONFIG, fetch: hub.fetch, now: () => T0 },
    );
    expect(result).toMatchObject({
      ok: true,
      created: false,
      connection: {
        id: existing.id,
        name: 'Guest help desk',
        authKind: 'oauth',
        replyAs: 'A-900',
        inboxIds: ['7'],
      },
    });
    // The edit form reads the account with the OAuth token.
    const switched = await updateHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      existing.id,
      { token: PRIVATE_TOKEN },
      deps,
    );
    expect(switched).toMatchObject({ authKind: 'private_app', scopes: [] });
    expect(hub.state.revoked).toEqual(['refresh-1']);
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(hubspotConnections)
        .where(eq(hubspotConnections.id, existing.id as HubspotConnectionId)),
    );
    expect(row).toMatchObject({ refreshTokenEnc: null, tokenExpiresAt: null });
  });

  it('renews the access token in the poller and stops when HubSpot refuses to renew', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const { started, state } = await begin(acme);
    const result = await finishHubspotInstall(
      actorOf(acme),
      acme.workspaceId,
      { cookie: started.cookie, state, code: 'code-1', error: null, sessionId: SESSION },
      { vault, config: CONFIG, fetch: hub.fetch, now: () => T0 },
    );
    if (!result.ok) throw new Error('install failed');
    const target = {
      orgId: acme.orgId,
      workspaceId: acme.workspaceId,
      connectionId: result.connection.id,
    };
    const poll = (now: Date) =>
      pollHubspotConnection(target, {
        vault,
        oauth: CONFIG.client,
        fetch: hub.fetch,
        clock: { now: () => now },
      });
    // 15 minutes in: still 15 left, no renewal.
    expect((await poll(plus(15))).status).toBe('active');
    expect(hub.state.refreshes).toBe(0);
    // 25 minutes in: under ten minutes left, so the poller renews it first.
    expect((await poll(plus(25))).status).toBe('active');
    expect(hub.state.refreshes).toBe(1);
    const stored = await hubspotCredentialStore(vault).load(target);
    expect(stored).toMatchObject({ accessToken: 'access-2', expiresAt: plus(55).getTime() });
    // The app was uninstalled: the renewal is refused and the connection stops with OAuth copy.
    hub.state.refresh.clear();
    expect((await poll(plus(50))).status).toBe('failed');
    const [view] = await listHubspotConnections(actorOf(acme), acme.workspaceId);
    expect(view).toMatchObject({
      status: 'failed',
      lastError: INTEGRATION_COPY.hubspot.oauthRefused,
    });
  });

  it('revokes the refresh token when the connection is disconnected', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const { started, state } = await begin(acme);
    const result = await finishHubspotInstall(
      actorOf(acme),
      acme.workspaceId,
      { cookie: started.cookie, state, code: 'code-1', error: null, sessionId: SESSION },
      { vault, config: CONFIG, fetch: hub.fetch, now: () => T0 },
    );
    if (!result.ok) throw new Error('install failed');
    expect(
      await deleteHubspotConnection(actorOf(acme), acme.workspaceId, result.connection.id, {
        vault,
        oauth: CONFIG.client,
        fetch: hub.fetch,
      }),
    ).toEqual({ revoked: true });
    expect(hub.state.revoked).toEqual(['refresh-1']);
    expect(await listHubspotConnections(actorOf(acme), acme.workspaceId)).toEqual([]);
  });
});

describe('HubSpot CRM actions (D-243)', () => {
  async function connection(
    acme: SignUpCreated,
    hub: ReturnType<typeof fakeHubspot>,
    token = PRIVATE_TOKEN,
  ) {
    return createHubspotConnection(
      actorOf(acme),
      acme.workspaceId,
      { token, replyAs: 'A-900', allInboxes: true },
      { vault, fetch: hub.fetch, now: () => T0 },
    );
  }

  it('turns an action into a connector contract the builder and agents can use', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const hsc = await connection(acme, hub);
    const on = await updateHubspotAction(actorOf(acme), acme.workspaceId, hsc.id, 'create_ticket', {
      enabled: true,
    });
    expect(on.actionPrefix).toBe('hubspot');
    const action = on.actions.find((a) => a.name === 'create_ticket');
    expect(action).toMatchObject({
      enabled: true,
      contractName: 'hubspot.create_ticket',
      risk: 'medium',
      riskOverride: null,
      missingScopes: [],
    });
    const [contract] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(contracts)
        .where(eq(contracts.id, action?.contractId as never)),
    );
    expect(contract).toMatchObject({
      name: 'hubspot.create_ticket',
      status: 'active',
      risk: 'medium',
    });

    const tools = await listConnectorTools(tenantOf(acme), acme.workspaceId);
    expect(tools).toEqual([
      expect.objectContaining({
        connectionId: hsc.id,
        tool: 'create_ticket',
        title: 'Create a ticket',
        contractName: 'hubspot.create_ticket',
        risk: 'medium',
        readOnly: false,
        inputSchema: expect.objectContaining({ required: ['subject'] }),
      }),
    ]);

    // An admin's tier and approval switch reach the contract.
    await updateHubspotAction(actorOf(acme), acme.workspaceId, hsc.id, 'create_ticket', {
      riskOverride: 'high',
      requireApproval: true,
    });
    const [changed] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(contracts)
        .where(eq(contracts.id, action?.contractId as never)),
    );
    expect(changed).toMatchObject({ risk: 'high' });
    expect(changed?.approvalPolicy).toMatch(/^Always/);

    // Off deprecates; on again takes the same contract back.
    await updateHubspotAction(actorOf(acme), acme.workspaceId, hsc.id, 'create_ticket', {
      enabled: false,
    });
    expect(await listConnectorTools(tenantOf(acme), acme.workspaceId)).toEqual([]);
    const again = await updateHubspotAction(
      actorOf(acme),
      acme.workspaceId,
      hsc.id,
      'create_ticket',
      { enabled: true },
    );
    expect(again.actions.find((a) => a.name === 'create_ticket')?.contractId).toBe(
      action?.contractId,
    );

    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(ledgerEntries).where(eq(ledgerEntries.type, 'integration.updated')),
    );
    expect(entries.map((e) => e.summary)).toEqual([
      'HubSpot action hubspot.create_ticket turned on',
      'HubSpot action hubspot.create_ticket changed',
      'HubSpot action hubspot.create_ticket turned off',
      'HubSpot action hubspot.create_ticket turned on',
    ]);
  });

  it('refuses builders and unknown actions, gives a second account its own prefix', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const hsc = await connection(acme, hub);
    await expect(
      updateHubspotAction(actorOf(acme, 'builder'), acme.workspaceId, hsc.id, 'add_note', {
        enabled: true,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      updateHubspotAction(actorOf(acme), acme.workspaceId, hsc.id, 'delete_contact', {
        enabled: true,
      }),
    ).rejects.toMatchObject({ message: HUBSPOT_ACTION_COPY.notFound });
    const bravo = await signUp();
    await expect(
      updateHubspotAction(actorOf(bravo), bravo.workspaceId, hsc.id, 'add_note', { enabled: true }),
    ).rejects.toBeInstanceOf(NotFound);
    await updateHubspotAction(actorOf(acme), acme.workspaceId, hsc.id, 'add_note', {
      enabled: true,
    });
    // A second HubSpot account in the workspace.
    const second = await connection(acme, hub, SECOND_TOKEN);
    const on = await updateHubspotAction(actorOf(acme), acme.workspaceId, second.id, 'add_note', {
      enabled: true,
    });
    expect(on.actions.find((a) => a.name === 'add_note')?.contractName).toBe('hubspot_2.add_note');
  });

  it('deprecates action contracts with the connection and lets a new connection take them back', async () => {
    const acme = await signUp();
    const hub = fakeHubspot();
    const first = await connection(acme, hub);
    const on = await updateHubspotAction(
      actorOf(acme),
      acme.workspaceId,
      first.id,
      'update_contact',
      { enabled: true },
    );
    const contractId = on.actions.find((a) => a.name === 'update_contact')?.contractId;
    await deleteHubspotConnection(actorOf(acme), acme.workspaceId, first.id);
    const [deprecated] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ status: contracts.status })
        .from(contracts)
        .where(eq(contracts.id, contractId as never)),
    );
    expect(deprecated).toEqual({ status: 'deprecated' });
    const second = await connection(acme, hub);
    const back = await updateHubspotAction(
      actorOf(acme),
      acme.workspaceId,
      second.id,
      'update_contact',
      { enabled: true },
    );
    expect(back.actions.find((a) => a.name === 'update_contact')).toMatchObject({
      contractId,
      contractName: 'hubspot.update_contact',
    });
  });
});
