// Tenant isolation, apps/api (T8.2, SPEC §12.2, SEC-01, SEC-02, D-177).
//
// Every route the server registers is captured from Fastify's route table (an onRoute hook on the
// real buildServer), so a route added later fails this suite until it has a case below. Each case
// calls the route as tenant A (A's API key, OAuth token, SCIM token or hook secret) aimed at tenant
// B: B's run, event, approval, workspace, SCIM user or group, or B's hook. Every response must be a refusal
// (401, 403 or 404) or, for A's own lists, carry nothing of B's; and B's rows must be unchanged.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { closeDatabase, SIGNATURE_HEADER, signWebhookBody } from '@weir/core';
import {
  type IsolationTenants,
  leakedIds,
  seedIsolationTenants,
  tenantDigest,
} from '@weir/core/test/isolation-fixture';
import { blankFlowDraft } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { startPostgres, type TestPostgres } from '@weir/testing';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const routes = vi.hoisted(() => [] as { method: string; url: string }[]);

// The real Fastify, with an onRoute hook that records the route table as buildServer fills it.
vi.mock('fastify', async (importOriginal) => {
  const mod = await importOriginal<typeof import('fastify')>();
  const create = ((options?: Parameters<typeof mod.default>[0]) => {
    const app = mod.default(options);
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) routes.push({ method, url: route.url });
    });
    return app;
  }) as typeof mod.default;
  return { ...mod, default: create };
});

const { buildServer } = await import('./server');

const migrateScript = fileURLToPath(
  new URL('../../../packages/db/scripts/migrate.ts', import.meta.url),
);

async function migrate(ownerUrl: string): Promise<void> {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', migrateScript], {
    env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
  });
}

const logger = createLogger({ serviceName: 'weir-api-isolation-test', level: 'fatal' });

/** A request aimed at B, and the statuses that count as a refusal or a harmless answer. */
interface Probe {
  request: InjectOptions;
  /** Statuses that are acceptable. Default: 401, 403, 404. */
  allow?: number[];
}

const REFUSED = [401, 403, 404];
const JSON_TYPE = { 'content-type': 'application/json' };
const FORM_TYPE = { 'content-type': 'application/x-www-form-urlencoded' };
const SCIM_TYPE = { 'content-type': 'application/scim+json' };

let pg: TestPostgres;
let app: FastifyInstance;
let t: IsolationTenants;

const one = (prefix: string) => {
  const id = t.foreign.byPrefix(prefix)[0];
  if (!id) throw new Error(`B has no ${prefix} ID.`);
  return id;
};
const key = () => ({ authorization: `Bearer ${t.a.apiKey.secret}` });
const scim = () => ({ authorization: `Bearer ${t.a.scimToken}` });
const oauth = () => ({ authorization: `Bearer ${t.a.mcpOAuth.accessToken}` });
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

/** Signs a hook body with A's web chat secret: right for A's hook, wrong for B's. */
function signed(body: string) {
  const secret = t.a.seed.webchat.secret;
  if (!secret) throw new Error('A’s web chat secret was not kept.');
  return {
    ...JSON_TYPE,
    [SIGNATURE_HEADER]: signWebhookBody(secret, body, Math.floor(Date.now() / 1000)),
  };
}

const scimUser = (domain: string) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
  userName: `amelia.hart@${domain}`,
  active: false,
  emails: [{ primary: true, type: 'work', value: `amelia.hart@${domain}` }],
  name: { formatted: 'Amelia Hart', familyName: 'Hart', givenName: 'Amelia' },
});
const PATCH = {
  schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
  Operations: [{ op: 'replace', path: 'active', value: false }],
};

/** One or more probes per route, keyed "METHOD url" as Fastify registered it. */
const CASES: Record<string, () => Probe[]> = {
  // Public: no tenant data.
  'GET /health': () => [{ request: { method: 'GET', url: '/health' }, allow: [200] }],
  'GET /v1/openapi.json': () => [
    { request: { method: 'GET', url: '/v1/openapi.json' }, allow: [200] },
  ],
  // The key decides the workspace; a foreign workspace in the body changes nothing.
  'POST /v1/events': () => [
    {
      request: {
        method: 'POST',
        url: '/v1/events',
        headers: { ...key(), ...JSON_TYPE, 'idempotency-key': 'isolation-1' },
        payload: JSON.stringify({
          name: 'isolation.probe.requested',
          data: { reservationId: 'AA-26001' },
          workspaceId: t.b.workspaceId,
        }),
      },
      allow: [...REFUSED, 400, 422],
    },
  ],
  // D-345: who the credential belongs to; the key decides the workspace, so only A's comes back.
  'GET /v1/me': () => [{ request: { method: 'GET', url: '/v1/me', headers: key() }, allow: [200] }],
  'GET /v1/runs': () => [
    {
      request: { method: 'GET', url: `/v1/runs?flowId=${one('flw')}`, headers: key() },
      allow: [200],
    },
  ],
  'GET /v1/runs/:id': () => [
    { request: { method: 'GET', url: `/v1/runs/${one('run')}`, headers: key() } },
  ],
  'POST /v1/runs/:id/retry': () => [
    { request: { method: 'POST', url: `/v1/runs/${one('run')}/retry`, headers: key() } },
  ],
  'POST /v1/runs/:id/cancel': () => [
    { request: { method: 'POST', url: `/v1/runs/${one('run')}/cancel`, headers: key() } },
  ],
  'GET /v1/events/:id': () => [
    { request: { method: 'GET', url: `/v1/events/${one('evt')}`, headers: key() } },
  ],
  'GET /v1/approvals': () => [
    {
      request: { method: 'GET', url: '/v1/approvals?status=pending', headers: key() },
      allow: [200],
    },
  ],
  'POST /v1/approvals/:id': () => [
    {
      request: {
        method: 'POST',
        url: `/v1/approvals/${one('apr')}`,
        headers: { ...key(), ...JSON_TYPE },
        payload: JSON.stringify({ decision: 'approved' }),
      },
    },
  ],
  'GET /v1/ledger': () => [
    {
      request: { method: 'GET', url: `/v1/ledger?correlationId=${one('cor')}`, headers: key() },
      allow: [200],
    },
  ],
  'POST /v1/ledger/verify': () => [
    { request: { method: 'POST', url: '/v1/ledger/verify', headers: key() }, allow: [200] },
  ],
  // A's own lists: nothing of B's in them (the leak check reads every ID in the body).
  'GET /v1/events': () => [
    {
      request: { method: 'GET', url: `/v1/events?correlationId=${one('cor')}`, headers: key() },
      allow: [200],
    },
    { request: { method: 'GET', url: '/v1/events', headers: key() }, allow: [200] },
  ],
  'GET /v1/approvals/:id': () => [
    { request: { method: 'GET', url: `/v1/approvals/${one('apr')}`, headers: key() } },
  ],
  'GET /v1/contracts': () => [
    { request: { method: 'GET', url: '/v1/contracts', headers: key() }, allow: [200] },
  ],
  'GET /v1/agents': () => [
    { request: { method: 'GET', url: '/v1/agents', headers: key() }, allow: [200] },
  ],
  'GET /v1/flows': () => [
    { request: { method: 'GET', url: '/v1/flows', headers: key() }, allow: [200] },
  ],
  // B's flow, by ID, through every flow route.
  'GET /v1/flows/:id': () => [
    { request: { method: 'GET', url: `/v1/flows/${one('flw')}`, headers: key() } },
  ],
  'GET /v1/flows/:id/versions': () => [
    { request: { method: 'GET', url: `/v1/flows/${one('flw')}/versions`, headers: key() } },
  ],
  'GET /v1/flows/:id/versions/:version': () => [
    { request: { method: 'GET', url: `/v1/flows/${one('flw')}/versions/1`, headers: key() } },
  ],
  'PUT /v1/flows/:id/draft': () => [
    {
      request: {
        method: 'PUT',
        url: `/v1/flows/${one('flw')}/draft`,
        headers: { ...key(), ...JSON_TYPE },
        payload: JSON.stringify({
          expectedRevision: 1,
          draft: blankFlowDraft({ kind: 'event', name: 'isolation.probe.requested' }),
        }),
      },
    },
  ],
  'POST /v1/flows/:id/publish': () => [
    {
      request: {
        method: 'POST',
        url: `/v1/flows/${one('flw')}/publish`,
        headers: { ...key(), ...JSON_TYPE },
        payload: JSON.stringify({ expectedRevision: 1, note: 'Taken over' }),
      },
    },
  ],
  // Creating and validating act in A's workspace only; B's rows stay as they were.
  'POST /v1/flows': () => [
    {
      request: {
        method: 'POST',
        url: '/v1/flows',
        headers: { ...key(), ...JSON_TYPE },
        payload: JSON.stringify({
          name: 'Isolation probe',
          draft: blankFlowDraft({ kind: 'event', name: 'isolation.probe.requested' }),
        }),
      },
      allow: [...REFUSED, 201, 400],
    },
  ],
  'POST /v1/flows/validate': () => [
    {
      request: {
        method: 'POST',
        url: '/v1/flows/validate',
        headers: { ...key(), ...JSON_TYPE },
        payload: JSON.stringify({
          draft: blankFlowDraft({ kind: 'event', name: 'isolation.probe.requested' }),
        }),
      },
      allow: [...REFUSED, 200, 400],
    },
  ],
  // Contract names are the same in both tenants; the call stays in A's workspace.
  'POST /v1/contracts/:name': () => [
    {
      request: {
        method: 'POST',
        url: '/v1/contracts/isolation.unknown',
        headers: { ...key(), ...JSON_TYPE },
        payload: JSON.stringify({ reservationId: 'AA-26001' }),
      },
    },
  ],
  // B's hook: A's secret does not sign for it.
  'POST /v1/hooks/:workspaceId/:slug': () => {
    const body = JSON.stringify({
      messageId: 'isolation-m2',
      conversationId: 'isolation-conversation',
      message: 'Hello',
      guest: { name: 'Jane Smith' },
    });
    return [
      {
        request: {
          method: 'POST',
          url: `/v1/hooks/${t.b.workspaceId}/${t.b.seed.webchat.slug}`,
          headers: signed(body),
          payload: body,
        },
      },
      // A's slug under B's workspace.
      {
        request: {
          method: 'POST',
          url: `/v1/hooks/${t.b.workspaceId}/${t.a.seed.webchat.slug}`,
          headers: signed(body),
          payload: body,
        },
      },
    ];
  },
  'POST /v1/hooks/:workspaceId/:slug/replies': () => {
    const body = JSON.stringify({ conversationId: 'isolation-conversation' });
    return [
      {
        request: {
          method: 'POST',
          url: `/v1/hooks/${t.b.workspaceId}/${t.b.seed.webchat.slug}/replies`,
          headers: signed(body),
          payload: body,
        },
      },
    ];
  },
  // D-238: B's HubSpot connection. Nothing A holds can sign for B's app secret.
  'POST /v1/hooks/hubspot/:connectionId': () => {
    const body = JSON.stringify([
      { subscriptionType: 'conversation.newMessage', objectId: 1, messageId: 'isolation-m3' },
    ]);
    return [
      {
        request: {
          method: 'POST',
          url: `/v1/hooks/hubspot/${one('hsc')}`,
          headers: {
            ...JSON_TYPE,
            'x-hubspot-signature-v3': 'aXNvbGF0aW9u',
            'x-hubspot-request-timestamp': String(Date.now()),
          },
          payload: body,
        },
      },
    ];
  },
  // Weir's HubSpot app (D-313): signed with the app's client secret, which the test server does not
  // have, so a forged call naming B's workspace or portal is refused.
  ...Object.fromEntries(
    [
      '/v1/hooks/hubspot/app',
      '/v1/hooks/hubspot/actions/create-event',
      '/v1/hooks/hubspot/actions/create-event/workspaces',
    ].map((url) => [
      `POST ${url}`,
      (): Probe[] => [
        {
          request: {
            method: 'POST',
            url,
            headers: {
              ...JSON_TYPE,
              'x-hubspot-signature-v3': 'aXNvbGF0aW9u',
              'x-hubspot-request-timestamp': String(Date.now()),
            },
            payload: JSON.stringify({
              portalId: 1,
              inputFields: { workspaceId: t.b.workspaceId, eventName: 'isolation.probe.requested' },
            }),
          },
        },
      ],
    ]),
  ),
  // D-350: B's Stripe connection. Nothing A holds signs for B's endpoint secret.
  'POST /v1/hooks/stripe/:connectionId': () => {
    const body = JSON.stringify({ id: 'evt_isolation', type: 'payment_intent.succeeded' });
    return [
      {
        request: {
          method: 'POST',
          url: `/v1/hooks/stripe/${one('stc')}`,
          headers: { ...JSON_TYPE, 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=00` },
          payload: body,
        },
      },
    ];
  },
  // D-351: B's Aircall connection. A does not know B's webhook token.
  'POST /v1/hooks/aircall/:connectionId': () => [
    {
      request: {
        method: 'POST',
        url: `/v1/hooks/aircall/${one('acn')}`,
        headers: JSON_TYPE,
        payload: JSON.stringify({
          event: 'call.ended',
          resource: 'call',
          timestamp: Math.floor(Date.now() / 1000),
          token: 'isolation-wrong-token',
          data: { id: 1 },
        }),
      },
    },
  ],
  // A's key, and A's OAuth access token (D-265), against B's workspace MCP server.
  ...Object.fromEntries(
    ['/v1/mcp/:workspaceId', '/mcp/:workspaceId'].flatMap((url) =>
      ['GET', 'POST', 'DELETE'].map((method) => [
        `${method} ${url}`,
        (): Probe[] =>
          [key(), oauth()].map((credential) => ({
            request: {
              method: method as 'GET',
              url: url.replace(':workspaceId', t.b.workspaceId),
              headers: {
                ...credential,
                ...(method === 'POST' ? JSON_TYPE : {}),
                accept: 'application/json, text/event-stream',
              },
              ...(method === 'POST'
                ? {
                    payload: JSON.stringify({
                      jsonrpc: '2.0',
                      id: 1,
                      method: 'tools/list',
                      params: {},
                    }),
                  }
                : {}),
            },
          })),
      ]),
    ),
  ),
  // OAuth discovery documents (D-263): public, nothing of any tenant but the workspace ID asked.
  'GET /.well-known/oauth-authorization-server': () => [
    { request: { method: 'GET', url: '/.well-known/oauth-authorization-server' }, allow: [200] },
  ],
  ...Object.fromEntries(
    ['/v1/mcp', '/mcp'].map((path) => [
      `GET /.well-known/oauth-protected-resource${path}/:workspaceId`,
      (): Probe[] => [
        {
          request: {
            method: 'GET',
            url: `/.well-known/oauth-protected-resource${path}/${t.b.workspaceId}`,
          },
          allow: [200],
        },
      ],
    ]),
  ),
  ...Object.fromEntries(
    ['/oauth/register', '/oauth/token', '/oauth/revoke'].map((url) => [
      `OPTIONS ${url}`,
      (): Probe[] => [{ request: { method: 'OPTIONS', url }, allow: [204] }],
    ]),
  ),
  // Registering a client touches no tenant.
  'POST /oauth/register': () => [
    {
      request: {
        method: 'POST',
        url: '/oauth/register',
        headers: JSON_TYPE,
        payload: JSON.stringify({
          client_name: 'Isolation probe',
          redirect_uris: ['http://127.0.0.1:9/callback'],
          token_endpoint_auth_method: 'none',
        }),
      },
      allow: [201],
    },
  ],
  // A's client with A's refresh token, asking for B's workspace; and A's client with B's grant.
  'POST /oauth/token': () => [
    {
      request: {
        method: 'POST',
        url: '/oauth/token',
        headers: FORM_TYPE,
        payload: form({
          grant_type: 'refresh_token',
          refresh_token: t.a.mcpOAuth.refreshToken,
          client_id: t.a.mcpOAuth.clientId,
          resource: `https://mcp.weir.test/mcp/${t.b.workspaceId}`,
        }),
      },
      allow: [400],
    },
    {
      request: {
        method: 'POST',
        url: '/oauth/token',
        headers: FORM_TYPE,
        payload: form({
          grant_type: 'authorization_code',
          code: `wac_${'0'.repeat(40)}`,
          code_verifier: 'isolation-verifier-0123456789-abcdefghijklmnopqrstuvwxyz',
          client_id: t.b.mcpOAuth.clientId,
        }),
      },
      allow: [400],
    },
  ],
  // A's client revoking a token it does not hold: answered as success, nothing of B's changes.
  'POST /oauth/revoke': () => [
    {
      request: {
        method: 'POST',
        url: '/oauth/revoke',
        headers: FORM_TYPE,
        payload: form({
          token: `wat_${'0'.repeat(40)}`,
          client_id: t.a.mcpOAuth.clientId,
        }),
      },
      allow: [200],
    },
  ],
  // A's key or a session asking for B's workspace stream.
  'GET /v1/stream': () => [
    {
      request: { method: 'GET', url: `/v1/stream?ws=${t.b.workspaceId}`, headers: key() },
      allow: [...REFUSED, 400],
    },
    {
      request: { method: 'GET', url: `/v1/stream?ws=${t.b.workspaceId}` },
      allow: [...REFUSED, 400],
    },
  ],
  // SCIM discovery documents: static.
  'GET /scim/v2/ServiceProviderConfig': () => [
    { request: { method: 'GET', url: '/scim/v2/ServiceProviderConfig' }, allow: [200] },
  ],
  'GET /scim/v2/ResourceTypes': () => [
    { request: { method: 'GET', url: '/scim/v2/ResourceTypes' }, allow: [200] },
  ],
  'GET /scim/v2/ResourceTypes/:id': () => [
    { request: { method: 'GET', url: '/scim/v2/ResourceTypes/User' }, allow: [200] },
  ],
  'GET /scim/v2/Schemas': () => [
    { request: { method: 'GET', url: '/scim/v2/Schemas' }, allow: [200] },
  ],
  'GET /scim/v2/Schemas/:id': () => [
    {
      request: {
        method: 'GET',
        url: '/scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:User',
      },
      allow: [200],
    },
  ],
  // SCIM resources with A's token: B's users (member IDs) and groups are not found.
  'GET /scim/v2/Users': () => [
    {
      request: {
        method: 'GET',
        url: `/scim/v2/Users?filter=${encodeURIComponent(`userName eq "amelia.hart@${t.b.slug}.isolation.example"`)}`,
        headers: scim(),
      },
      allow: [200],
    },
  ],
  'GET /scim/v2/Users/:id': () => [
    { request: { method: 'GET', url: `/scim/v2/Users/${one('mem')}`, headers: scim() } },
  ],
  // Creating a user with B's domain lands in A (or is refused); nothing of B changes.
  'POST /scim/v2/Users': () => [
    {
      request: {
        method: 'POST',
        url: '/scim/v2/Users',
        headers: { ...scim(), ...SCIM_TYPE },
        payload: JSON.stringify(scimUser(`${t.b.slug}.isolation.example`)),
      },
      allow: [...REFUSED, 201, 400, 409],
    },
  ],
  'PUT /scim/v2/Users/:id': () => [
    {
      request: {
        method: 'PUT',
        url: `/scim/v2/Users/${one('mem')}`,
        headers: { ...scim(), ...SCIM_TYPE },
        payload: JSON.stringify(scimUser(`${t.b.slug}.isolation.example`)),
      },
    },
  ],
  'PATCH /scim/v2/Users/:id': () => [
    {
      request: {
        method: 'PATCH',
        url: `/scim/v2/Users/${one('mem')}`,
        headers: { ...scim(), ...SCIM_TYPE },
        payload: JSON.stringify(PATCH),
      },
    },
  ],
  'DELETE /scim/v2/Users/:id': () => [
    { request: { method: 'DELETE', url: `/scim/v2/Users/${one('mem')}`, headers: scim() } },
  ],
  'GET /scim/v2/Groups': () => [
    { request: { method: 'GET', url: '/scim/v2/Groups', headers: scim() }, allow: [200] },
  ],
  'GET /scim/v2/Groups/:id': () => [
    { request: { method: 'GET', url: `/scim/v2/Groups/${one('grp')}`, headers: scim() } },
  ],
  // A group in A that names B's member: the member is not A's, so it is refused or dropped.
  'POST /scim/v2/Groups': () => [
    {
      request: {
        method: 'POST',
        url: '/scim/v2/Groups',
        headers: { ...scim(), ...SCIM_TYPE },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
          displayName: 'Isolation probe',
          members: [{ value: one('mem') }],
        }),
      },
      allow: [...REFUSED, 201, 400],
    },
  ],
  'PUT /scim/v2/Groups/:id': () => [
    {
      request: {
        method: 'PUT',
        url: `/scim/v2/Groups/${one('grp')}`,
        headers: { ...scim(), ...SCIM_TYPE },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
          displayName: 'Taken over',
          members: [],
        }),
      },
    },
  ],
  'PATCH /scim/v2/Groups/:id': () => [
    {
      request: {
        method: 'PATCH',
        url: `/scim/v2/Groups/${one('grp')}`,
        headers: { ...scim(), ...SCIM_TYPE },
        payload: JSON.stringify({
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'replace', path: 'displayName', value: 'Taken over' }],
        }),
      },
    },
  ],
  'DELETE /scim/v2/Groups/:id': () => [
    { request: { method: 'DELETE', url: `/scim/v2/Groups/${one('grp')}`, headers: scim() } },
  ],
};

/** The route table without the HEAD twins Fastify adds for each GET. */
function routeTable(): string[] {
  const all = new Set(routes.map((r) => `${r.method} ${r.url}`));
  return [...all].filter((r) => !(r.startsWith('HEAD ') && all.has(`GET ${r.slice(5)}`))).sort();
}

beforeAll(async () => {
  pg = await startPostgres({ migrate });
  process.env.DATABASE_URL = pg.appUrl;
  process.env.DATABASE_OWNER_URL = pg.ownerUrl;
  t = await seedIsolationTenants(pg);
  app = await buildServer({ logger, consoleUrl: 'https://app.weir.test' });
  await app.ready();
}, 600_000);

afterAll(async () => {
  await app?.close();
  await closeDatabase();
  await pg?.stop();
});

describe('api routes called as tenant A with tenant B’s IDs', () => {
  it('every registered route has a case', () => {
    expect(routeTable().length).toBeGreaterThan(30);
    expect(routeTable().filter((route) => !(route in CASES))).toEqual([]);
  });

  it('refuse, or answer without anything of B’s, and change nothing of B’s', async () => {
    const before = await tenantDigest(pg, t.b.orgId);
    const failures: string[] = [];
    for (const route of routeTable()) {
      const probes = CASES[route]?.() ?? [];
      for (const probe of probes) {
        const response = await app.inject(probe.request);
        const allowed = probe.allow ?? REFUSED;
        if (!allowed.includes(response.statusCode)) {
          failures.push(`${route}: ${response.statusCode} ${response.body.slice(0, 200)}`);
        }
        const passed = [probe.request.url, probe.request.payload];
        const leaked = leakedIds(response.body, t.foreign, passed);
        if (leaked.length > 0) failures.push(`${route}: leaked ${leaked.join(', ')}`);
      }
    }
    expect(failures).toEqual([]);
    const after = await tenantDigest(pg, t.b.orgId);
    const changed = [...before].filter(([table, digest]) => after.get(table) !== digest);
    expect(changed.map(([table]) => table)).toEqual([]);
  });
});
