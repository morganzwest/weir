// OAuth 2.1 for the workspace MCP server end to end (SPEC FR-111, D-263 to D-266): the api on a
// real port with the real core services, gateway and Postgres (Testcontainers). Metadata
// documents, dynamic registration, the authorization code flow with PKCE (the consent screen's
// core service stands in for the browser), tools/list and tools/call with an access token through
// the official MCP SDK client, refresh rotation and reuse detection, revocation, isolation between
// workspaces, and the API key path unchanged.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type ApiKeyManager,
  authenticateApiKey,
  authorizeMcpClient,
  closeDatabase,
  createApiKey,
  getEventForKey,
  listLedgerForKey,
  listMcpOAuthClients,
  revokeMcpOAuthClient,
  type SignUpCreated,
  seedSampleContracts,
  signUpOwner,
} from '@weir/core';
import { signUpSchema } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { startPostgres, type TestPostgres } from '@weir/testing';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from './server';

const migrateScript = fileURLToPath(
  new URL('../../../packages/db/scripts/migrate.ts', import.meta.url),
);

async function migrate(ownerUrl: string): Promise<void> {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', migrateScript], {
    env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
  });
}

const logger = createLogger({ serviceName: 'weir-api-mcp-oauth-int-test', level: 'warn' });
const ISSUER = 'https://api.weir.test';
const CONSOLE = 'https://app.weir.test';
const REDIRECT = 'http://127.0.0.1:33418/callback';
const VERIFIER = 'weir-int-test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function managerOf(created: SignUpCreated): ApiKeyManager {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role: 'owner',
  };
}

async function signUp(email: string, organisationName: string): Promise<SignUpCreated> {
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword: async (password) => `test-hash:${password.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

describe('MCP server OAuth against Postgres', () => {
  let pg: TestPostgres;
  let app: FastifyInstance;
  let owner: SignUpCreated;
  let other: SignUpCreated;
  let ownerSlug: string;
  let base: string;
  const clients: Client[] = [];

  beforeAll(async () => {
    pg = await startPostgres({ migrate });
    process.env.DATABASE_URL = pg.appUrl;
    process.env.DATABASE_OWNER_URL = pg.ownerUrl;
    owner = await signUp('owner@arvel.example', 'Arvel Hotels');
    other = await signUp('owner@bravo.example', 'Bravo Stays');
    ownerSlug = owner.slug;
    await seedSampleContracts(managerOf(owner), owner.workspaceId, 'arvel');
    app = await buildServer({ logger, publicUrl: ISSUER, consoleUrl: CONSOLE });
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  }, 300_000);

  afterAll(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await app?.close();
    await closeDatabase();
    await pg?.stop();
  });

  // New organisations require two-factor (D-36): this session signed in with a passkey.
  const person = (signInMethod: 'password' | 'passkey' = 'passkey') => ({
    id: owner.userId,
    name: 'Morgan West',
    factors: { totpEnabled: false, signInMethod },
  });

  const mcpUrl = (workspaceId = owner.workspaceId) => `${base}/v1/mcp/${workspaceId}`;

  async function register(body: Record<string, unknown>) {
    const response = await fetch(`${base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  async function publicClient(name = 'Claude test'): Promise<string> {
    const registered = await register({
      client_name: name,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
    });
    expect(registered.status).toBe(201);
    return registered.body.client_id as string;
  }

  /** What the consent screen does on "Allow": returns the authorization code. */
  async function allow(clientId: string, extra: Record<string, string> = {}): Promise<string> {
    const outcome = await authorizeMcpClient(
      person(),
      {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
        state: 'state-123',
        scope: 'contracts:call',
        ...extra,
      },
      { org: ownerSlug, workspaceId: owner.workspaceId, scopes: ['contracts:call'] },
    );
    if (outcome.kind !== 'redirect') throw new Error(`consent refused: ${JSON.stringify(outcome)}`);
    const url = new URL(outcome.url);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(url.searchParams.get('state')).toBe('state-123');
    const code = url.searchParams.get('code');
    if (!code) throw new Error('no code');
    return code;
  }

  async function token(fields: Record<string, string>, headers: Record<string, string> = {}) {
    const response = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    });
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  async function exchange(clientId: string, code: string): Promise<TokenPair> {
    const result = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(result.status).toBe(200);
    return result.body as unknown as TokenPair;
  }

  const toolsList = (accessToken: string, url = mcpUrl()) =>
    fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });

  async function ledgerOfType(type: string) {
    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: `Ledger reader ${type}`,
      scopes: ['ledger:read'],
    });
    const auth = await authenticateApiKey(secret, { now: () => new Date() });
    if (!auth.ok) throw new Error('key did not authenticate');
    return (await listLedgerForKey(auth.key, { type, afterSeq: null, limit: 100 })).items;
  }

  it('publishes the metadata documents and challenges with resource_metadata (RFC 9728, RFC 8414)', async () => {
    const as = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(as.status).toBe(200);
    expect(await as.json()).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${CONSOLE}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      registration_endpoint: `${ISSUER}/oauth/register`,
      revocation_endpoint: `${ISSUER}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['contracts:call'],
    });

    for (const path of ['/v1/mcp', '/mcp']) {
      const prm = await fetch(
        `${base}/.well-known/oauth-protected-resource${path}/${owner.workspaceId}`,
      );
      expect(prm.status).toBe(200);
      expect(await prm.json()).toEqual({
        resource: `${base}${path}/${owner.workspaceId}`,
        authorization_servers: [ISSUER],
        scopes_supported: ['contracts:call'],
        bearer_methods_supported: ['header'],
        resource_name: 'Weir workspace MCP server',
      });

      const unauthenticated = await fetch(`${base}${path}/${owner.workspaceId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.headers.get('www-authenticate')).toBe(
        `Bearer realm="weir", resource_metadata="${base}/.well-known/oauth-protected-resource${path}/${owner.workspaceId}"`,
      );
    }
    expect(
      (await fetch(`${base}/.well-known/oauth-protected-resource/v1/mcp/not-a-workspace`)).status,
    ).toBe(404);
  });

  it('registers clients (RFC 7591) and refuses unsafe redirect URIs', async () => {
    const confidential = await register({
      client_name: 'Server-side agent',
      redirect_uris: ['https://agent.example/callback'],
    });
    expect(confidential.status).toBe(201);
    expect(confidential.body).toMatchObject({
      client_id: expect.stringMatching(/^ocl_/),
      client_secret: expect.stringMatching(/^wcs_[0-9a-hjkmnp-tv-z]{40}$/),
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });

    const unsafe = await register({ redirect_uris: ['http://agent.example/callback'] });
    expect(unsafe).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } });
    const script = await register({ redirect_uris: ['javascript:alert(1)'] });
    expect(script).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } });
  });

  it('runs the authorization code flow with PKCE, then lists and calls tools as the person', async () => {
    const clientId = await publicClient();
    const code = await allow(clientId, {
      resource: `https://mcp.weir.test/v1/mcp/${owner.workspaceId}`,
    });

    const wrongVerifier = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: `${VERIFIER}-wrong`,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(wrongVerifier).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });

    const issued = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(issued.status).toBe(200);
    expect(issued.headers.get('cache-control')).toBe('no-store');
    const pair = issued.body as unknown as TokenPair;
    expect(pair).toMatchObject({
      access_token: expect.stringMatching(/^wat_/),
      refresh_token: expect.stringMatching(/^wrt_/),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'contracts:call',
    });

    const client = new Client({ name: 'weir-oauth-int-test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl()), {
        requestInit: { headers: { Authorization: `Bearer ${pair.access_token}` } },
      }),
    );
    clients.push(client);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('guest_checkin_early_request');

    const result = await client.callTool({
      name: 'guest_checkin_early_request',
      arguments: {
        reservationId: 'AA-24811',
        guestName: 'Amelia Hart',
        requestedTime: '12:30',
        conversationId: 'conv_1',
      },
    });
    expect(result.isError).toBeUndefined();
    const { eventId } = result.structuredContent as { eventId: string };

    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Reader',
      scopes: ['runs:read'],
    });
    const auth = await authenticateApiKey(secret, { now: () => new Date() });
    if (!auth.ok) throw new Error('key did not authenticate');
    const { event } = await getEventForKey(auth.key, eventId);
    expect(event).toMatchObject({
      name: 'guest.checkin.early_request',
      status: 'accepted',
      source: {
        kind: 'mcp',
        id: expect.stringMatching(/^ogr_/),
        label: 'Claude test for Morgan West',
      },
    });
    expect(event.checks.find((c) => c.k === 'Permission')).toMatchObject({
      ok: true,
      d: 'MCP client authorised through OAuth, contracts:call',
    });

    // The MCP tab lists the client with when it was last used (recorded after the response).
    let rows = await listMcpOAuthClients(managerOf(owner), owner.workspaceId);
    for (let i = 0; i < 20 && !rows.some((r) => r.lastUsedAt); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      rows = await listMcpOAuthClients(managerOf(owner), owner.workspaceId);
    }
    expect(rows.find((r) => r.clientId === clientId)).toMatchObject({
      clientName: 'Claude test',
      redirectHost: '127.0.0.1:33418',
      scopes: ['contracts:call'],
      authorisedByName: 'Morgan West',
      lastUsedAt: expect.any(String),
    });
    const authorized = await ledgerOfType('mcp_client.authorized');
    expect(authorized.some((e) => e.payload.clientId === clientId)).toBe(true);
  });

  it('rotates refresh tokens and revokes the grant when a replaced one comes back', async () => {
    const clientId = await publicClient('Rotating client');
    const first = await exchange(clientId, await allow(clientId));

    const refreshed = await token({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    const second = refreshed.body as unknown as TokenPair;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(second.access_token).not.toBe(first.access_token);
    expect((await toolsList(second.access_token)).status).toBe(200);

    // The replaced refresh token again: it leaked, so the client loses access.
    const reused = await token({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: clientId,
    });
    expect(reused).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const refused = await toolsList(second.access_token);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('www-authenticate')).toContain('error="invalid_token"');
    const again = await token({
      grant_type: 'refresh_token',
      refresh_token: second.refresh_token,
      client_id: clientId,
    });
    expect(again).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    const revoked = await ledgerOfType('mcp_client.revoked');
    expect(
      revoked.some(
        (e) => e.payload.clientId === clientId && e.payload.reason === 'refresh_token_reused',
      ),
    ).toBe(true);
  });

  it('refuses a code used twice and revokes what it issued', async () => {
    const clientId = await publicClient('Replayed code');
    const code = await allow(clientId);
    const pair = await exchange(clientId, code);
    const replay = await token({
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT,
      client_id: clientId,
    });
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect((await toolsList(pair.access_token)).status).toBe(401);
  });

  it('refuses a token once its client is revoked in the MCP tab or through the revocation endpoint', async () => {
    const tabClient = await publicClient('Revoked in the tab');
    const tabPair = await exchange(tabClient, await allow(tabClient));
    expect((await toolsList(tabPair.access_token)).status).toBe(200);
    const row = (await listMcpOAuthClients(managerOf(owner), owner.workspaceId)).find(
      (r) => r.clientId === tabClient,
    );
    if (!row) throw new Error('client not listed');
    await revokeMcpOAuthClient(managerOf(owner), owner.workspaceId, row.grantId);
    const refused = await toolsList(tabPair.access_token);
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { detail: string }).detail).toMatch(/revoked/);
    expect(
      (await listMcpOAuthClients(managerOf(owner), owner.workspaceId)).some(
        (r) => r.clientId === tabClient,
      ),
    ).toBe(false);

    const selfClient = await publicClient('Revoked by itself');
    const selfPair = await exchange(selfClient, await allow(selfClient));
    const revoke = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: selfPair.refresh_token,
        client_id: selfClient,
      }).toString(),
    });
    expect(revoke.status).toBe(200);
    expect((await toolsList(selfPair.access_token)).status).toBe(401);
  });

  it('keeps a token to its own workspace (isolation)', async () => {
    const clientId = await publicClient('Isolated client');
    const pair = await exchange(clientId, await allow(clientId));

    for (const url of [`${base}/v1/mcp/${other.workspaceId}`, `${base}/mcp/${other.workspaceId}`]) {
      const response = await toolsList(pair.access_token, url);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toContain('error="invalid_token"');
      expect(((await response.json()) as { detail: string }).detail).toMatch(/another workspace/);
    }

    // The organisation's two-factor rule applies on the consent screen too (D-265).
    const withoutSecondFactor = await authorizeMcpClient(
      person('password'),
      {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
      },
      { org: ownerSlug, workspaceId: owner.workspaceId, scopes: ['contracts:call'] },
    );
    expect(withoutSecondFactor).toMatchObject({ kind: 'error', code: 'two_factor' });

    // The person cannot pick a workspace of an organisation they are not in.
    const foreign = await authorizeMcpClient(
      person(),
      {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
      },
      { org: other.slug, workspaceId: other.workspaceId, scopes: ['contracts:call'] },
    );
    expect(foreign).toMatchObject({ kind: 'error', code: 'not_found' });

    // A refresh cannot move the grant to another workspace.
    const moved = await token({
      grant_type: 'refresh_token',
      refresh_token: pair.refresh_token,
      client_id: clientId,
      resource: `https://mcp.weir.test/v1/mcp/${other.workspaceId}`,
    });
    expect(moved).toMatchObject({ status: 400, body: { error: 'invalid_target' } });
  });

  it('authenticates confidential clients with their secret', async () => {
    const registered = await register({
      client_name: 'Confidential',
      redirect_uris: [REDIRECT],
    });
    const clientId = registered.body.client_id as string;
    const clientSecret = registered.body.client_secret as string;
    const code = await allow(clientId);
    const fields = {
      grant_type: 'authorization_code',
      code,
      code_verifier: VERIFIER,
      redirect_uri: REDIRECT,
    };
    const anonymous = await token({ ...fields, client_id: clientId });
    expect(anonymous).toMatchObject({ status: 401, body: { error: 'invalid_client' } });
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const ok = await token(fields, { authorization: `Basic ${basic}` });
    expect(ok.status).toBe(200);
  });

  it('leaves the API key path unchanged', async () => {
    const { secret } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Claude Desktop',
      scopes: ['contracts:call'],
      contractNames: ['guest.checkin.early_request'],
    });
    const listed = await toolsList(secret);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toEqual(['guest_checkin_early_request']);

    const { secret: eventsOnly } = await createApiKey(managerOf(owner), owner.workspaceId, {
      name: 'Events only',
      scopes: ['events:write'],
    });
    const forbidden = await toolsList(eventsOnly);
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { detail: string }).detail).toBe(
      'This API key does not have the contracts:call scope.',
    );
    const otherWorkspace = await toolsList(secret, `${base}/v1/mcp/${other.workspaceId}`);
    expect(otherWorkspace.status).toBe(403);
    const invalid = await toolsList('cdt_not-a-real-key');
    expect(invalid.status).toBe(401);
    expect(invalid.headers.get('www-authenticate')).toBe(
      'Bearer realm="weir", error="invalid_token"',
    );
  });
});
