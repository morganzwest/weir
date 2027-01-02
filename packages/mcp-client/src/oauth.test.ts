// OAuth sign-in for outbound MCP connections (D-300, D-301) against the stub PMS server acting as
// its own authorisation server: discovery, registration, PKCE, the code exchange, refreshing on
// expiry and on a 401 (once, shared), a refused refresh, and the tools/list_changed notice (D-303).

import { type PmsMcpStub, startPmsMcpStub } from '@weir/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { callMcpTool, listMcpTools } from './client';
import { McpError } from './errors';
import {
  createMcpOAuthTokenSource,
  createPkcePair,
  discoverMcpAuthorization,
  exchangeMcpAuthorizationCode,
  type McpOAuthClient,
  type McpOAuthGrant,
  type McpOAuthLockedResult,
  type McpOAuthState,
  type McpOAuthStore,
  mcpAuthorizationUrl,
  newOAuthState,
  pkceChallenge,
  registerMcpClient,
  wwwAuthenticateParams,
} from './oauth';
import { createMcpTransport, type McpHttpRequest, type McpTransport } from './transport';

const transport = createMcpTransport({ allowPrivate: true });
const http = () => ({ transport, signal: AbortSignal.timeout(10_000), allowPrivate: true });
const REDIRECT = 'http://127.0.0.1:3000/api/connections/oauth/callback';

let stub: PmsMcpStub | undefined;
afterEach(async () => {
  await stub?.close();
  stub = undefined;
});

/** An in-memory store that counts what it saved and whether the sign-in expired. */
function memoryStore(initial: McpOAuthState) {
  const state = { ...initial };
  const log = { saves: 0, expired: 0, locks: 0 };
  const store: McpOAuthStore = {
    async locked<T>(fn: (s: McpOAuthState) => Promise<McpOAuthLockedResult<T>>) {
      log.locks += 1;
      const result = await fn({ ...state });
      if (result.save) {
        state.grant = result.save;
        log.saves += 1;
      }
      if (result.expired) {
        state.grant = null;
        log.expired += 1;
      }
      return result.value;
    },
  };
  return { store, state, log };
}

/** Signs in to the stub as an admin would: discovery, registration, consent, exchange. */
async function signIn(s: PmsMcpStub, now = () => Date.now()) {
  const found = await discoverMcpAuthorization(s.url, http());
  const registered = await registerMcpClient(
    found.server,
    { redirectUri: REDIRECT, scope: found.scope },
    http(),
  );
  const pkce = createPkcePair();
  const state = newOAuthState();
  const redirect = await s.oauth?.authorize(
    mcpAuthorizationUrl({
      authorizationEndpoint: found.server.authorizationEndpoint,
      clientId: registered.clientId,
      redirectUri: REDIRECT,
      state,
      codeChallenge: pkce.challenge,
      scope: found.scope,
      resource: found.resource,
    }),
  );
  expect(redirect?.searchParams.get('state')).toBe(state);
  const client: McpOAuthClient = {
    tokenEndpoint: found.server.tokenEndpoint,
    clientId: registered.clientId,
    clientSecret: registered.clientSecret,
    authMethod: registered.authMethod,
    resource: found.resource,
    scope: found.scope ?? undefined,
  };
  const grant = await exchangeMcpAuthorizationCode(
    client,
    {
      code: redirect?.searchParams.get('code') ?? '',
      codeVerifier: pkce.verifier,
      redirectUri: REDIRECT,
    },
    { ...http(), now },
  );
  return { found, client, grant };
}

describe('discovery', () => {
  it('follows the 401 to the resource metadata and the authorisation server metadata', async () => {
    stub = await startPmsMcpStub({ oauth: { scopes: ['pms.read', 'pms.write'] } });
    const found = await discoverMcpAuthorization(stub.url, http());
    expect(found.resource).toBe(stub.url);
    expect(found.scope).toBe('pms.read pms.write');
    expect(found.server).toEqual({
      issuer: stub.oauth?.issuer,
      authorizationEndpoint: `${stub.oauth?.issuer}/authorize`,
      tokenEndpoint: `${stub.oauth?.issuer}/token`,
      registrationEndpoint: `${stub.oauth?.issuer}/register`,
      tokenAuthMethods: ['client_secret_basic', 'client_secret_post', 'none'],
    });
  });

  it('says a server without OAuth metadata cannot be signed in to', async () => {
    stub = await startPmsMcpStub({ token: 'stub-token' });
    const error = await discoverMcpAuthorization(stub.url, http()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe('auth');
    expect((error as McpError).message).toContain('does not say where to sign in');
  });

  /** A transport answering from a table of URLs (no network). */
  const scripted = (
    answers: Record<string, { status: number; body: unknown; headers?: Record<string, string> }>,
  ) => {
    const seen: string[] = [];
    const t: McpTransport = {
      async send(request: McpHttpRequest) {
        const url = request.url.toString();
        seen.push(url);
        const answer = answers[url] ?? { status: 404, body: {} };
        return {
          status: answer.status,
          headers: answer.headers ?? {},
          body: JSON.stringify(answer.body),
        };
      },
    };
    return { t, seen };
  };

  it('refuses resource metadata for another address', async () => {
    const { t } = scripted({
      'https://mcp.example/mcp': {
        status: 401,
        body: {},
        headers: {
          'www-authenticate':
            'Bearer resource_metadata="https://mcp.example/.well-known/oauth-protected-resource/mcp"',
        },
      },
      'https://mcp.example/.well-known/oauth-protected-resource/mcp': {
        status: 200,
        body: {
          resource: 'https://other.example/mcp',
          authorization_servers: ['https://idp.example'],
        },
      },
    });
    const error = await discoverMcpAuthorization('https://mcp.example/mcp', {
      transport: t,
      signal: AbortSignal.timeout(1000),
      allowPrivate: false,
    }).catch((e: unknown) => e);
    expect((error as McpError).message).toContain('another address');
  });

  it('refuses metadata that names another issuer, and a server without S256', async () => {
    const prm = {
      status: 200,
      body: {
        resource: 'https://mcp.example/mcp',
        authorization_servers: ['https://idp.example/tenant'],
      },
    };
    const meta = (extra: Record<string, unknown>) => ({
      status: 200,
      body: {
        issuer: 'https://idp.example/tenant',
        authorization_endpoint: 'https://idp.example/tenant/authorize',
        token_endpoint: 'https://idp.example/tenant/token',
        ...extra,
      },
    });
    const opts = (t: McpTransport) => ({
      transport: t,
      signal: AbortSignal.timeout(1000),
      allowPrivate: false,
    });

    const wrongIssuer = scripted({
      'https://mcp.example/.well-known/oauth-protected-resource/mcp': prm,
      'https://idp.example/.well-known/oauth-authorization-server/tenant': meta({
        issuer: 'https://evil.example',
      }),
    });
    const issuerError = await discoverMcpAuthorization(
      'https://mcp.example/mcp',
      opts(wrongIssuer.t),
    ).catch((e: unknown) => e);
    expect((issuerError as McpError).message).toContain('another issuer');

    const noS256 = scripted({
      'https://mcp.example/.well-known/oauth-protected-resource/mcp': prm,
      'https://idp.example/.well-known/openid-configuration/tenant': meta({
        code_challenge_methods_supported: ['plain'],
      }),
    });
    const pkceError = await discoverMcpAuthorization(
      'https://mcp.example/mcp',
      opts(noS256.t),
    ).catch((e: unknown) => e);
    expect((pkceError as McpError).message).toContain('PKCE');
    // RFC 8414 path insertion first, then OpenID Connect.
    expect(noS256.seen).toContain(
      'https://idp.example/.well-known/oauth-authorization-server/tenant',
    );
  });

  it('refuses endpoints the address guard blocks', async () => {
    const { t } = scripted({
      'https://mcp.example/.well-known/oauth-protected-resource/mcp': {
        status: 200,
        body: {
          resource: 'https://mcp.example/mcp',
          authorization_servers: ['https://idp.example'],
        },
      },
      'https://idp.example/.well-known/oauth-authorization-server': {
        status: 200,
        body: {
          issuer: 'https://idp.example',
          authorization_endpoint: 'https://idp.example/authorize',
          token_endpoint: 'http://169.254.169.254/token',
        },
      },
    });
    const error = await discoverMcpAuthorization('https://mcp.example/mcp', {
      transport: t,
      signal: AbortSignal.timeout(1000),
      allowPrivate: false,
    }).catch((e: unknown) => e);
    expect((error as McpError).message).toContain('address Weir can’t use');
  });
});

describe('sign-in', () => {
  it('registers, signs in with PKCE and lists the tools with the access token', async () => {
    stub = await startPmsMcpStub({ oauth: {}, sse: true });
    const { client, grant } = await signIn(stub);
    expect(stub.oauth?.registrations).toBe(1);
    expect(client.authMethod).toBe('client_secret_basic');
    expect(grant.refreshToken).toBeTruthy();
    const { store } = memoryStore({ client, grant });
    const tokens = createMcpOAuthTokenSource({
      key: 'mcp_a',
      state: { client, grant },
      store,
      transport,
      allowPrivate: true,
      now: () => Date.now(),
    });
    const listed = await listMcpTools(
      { url: stub.url, auth: { kind: 'oauth_authorization_code', tokens } },
      { transport },
      AbortSignal.timeout(10_000),
    );
    expect(listed.tools.map((t) => t.name)).toEqual(['get_availability', 'create_hold']);
  });

  it('refuses a code exchanged with the wrong verifier, without the server’s words', async () => {
    stub = await startPmsMcpStub({ oauth: { client: { id: 'pasted', secret: 'pasted-secret' } } });
    const found = await discoverMcpAuthorization(stub.url, http());
    const pkce = createPkcePair();
    const redirect = await stub.oauth?.authorize(
      mcpAuthorizationUrl({
        authorizationEndpoint: found.server.authorizationEndpoint,
        clientId: 'pasted',
        redirectUri: REDIRECT,
        state: 's',
        codeChallenge: pkce.challenge,
        scope: null,
        resource: found.resource,
      }),
    );
    const error = await exchangeMcpAuthorizationCode(
      {
        tokenEndpoint: found.server.tokenEndpoint,
        clientId: 'pasted',
        clientSecret: 'pasted-secret',
        authMethod: 'client_secret_post',
        resource: found.resource,
      },
      {
        code: redirect?.searchParams.get('code') ?? '',
        codeVerifier: createPkcePair().verifier,
        redirectUri: REDIRECT,
      },
      { ...http(), now: () => Date.now() },
    ).catch((e: unknown) => e);
    expect((error as McpError).code).toBe('auth');
    expect((error as McpError).retryable).toBe(false);
    expect((error as McpError).message).not.toContain('invalid_grant');
  });
});

describe('token source', () => {
  it('refreshes an expired access token once for concurrent callers and saves the rotated tokens', async () => {
    stub = await startPmsMcpStub({ oauth: {} });
    const { client, grant } = await signIn(stub);
    const expired: McpOAuthGrant = { ...grant, expiresAt: Date.now() - 1 };
    const memory = memoryStore({ client, grant: expired });
    const tokens = createMcpOAuthTokenSource({
      key: 'mcp_b',
      state: { client, grant: expired },
      store: memory.store,
      transport,
      allowPrivate: true,
      now: () => Date.now(),
    });
    const [a, b] = await Promise.all([
      tokens.accessToken(AbortSignal.timeout(10_000)),
      tokens.accessToken(AbortSignal.timeout(10_000)),
    ]);
    expect(a).toBe(b);
    expect(a).not.toBe(grant.accessToken);
    expect(memory.log.saves).toBe(1);
    expect(memory.state.grant?.refreshToken).not.toBe(grant.refreshToken);
    expect(stub.oauth?.tokenRequests.filter((r) => r.grant === 'refresh_token')).toEqual([
      { grant: 'refresh_token', ok: true },
    ]);
  });

  it('refreshes after a 401 and sends the request again', async () => {
    stub = await startPmsMcpStub({ oauth: {} });
    const { client, grant } = await signIn(stub);
    const memory = memoryStore({ client, grant });
    const tokens = createMcpOAuthTokenSource({
      key: 'mcp_c',
      state: { client, grant },
      store: memory.store,
      transport,
      allowPrivate: true,
      now: () => Date.now(),
    });
    stub.oauth?.revokeAccessTokens();
    const result = await callMcpTool(
      { url: stub.url, auth: { kind: 'oauth_authorization_code', tokens } },
      { transport },
      {
        name: 'get_availability',
        args: { unit: 'Hoxton 1.02', from: '2026-12-10', to: '2026-12-12' },
        idempotencyKey: 'run_x:check:1',
        signal: AbortSignal.timeout(10_000),
      },
    );
    expect(result.isError).not.toBe(true);
    expect(memory.log.saves).toBe(1);
  });

  it('marks the sign-in expired when the authorisation server refuses the refresh', async () => {
    stub = await startPmsMcpStub({ oauth: {} });
    const { client, grant } = await signIn(stub);
    const memory = memoryStore({ client, grant });
    const tokens = createMcpOAuthTokenSource({
      key: 'mcp_d',
      state: { client, grant },
      store: memory.store,
      transport,
      allowPrivate: true,
      now: () => Date.now(),
    });
    stub.oauth?.revokeAccessTokens();
    stub.oauth?.revokeRefreshTokens();
    const error = await listMcpTools(
      { url: stub.url, auth: { kind: 'oauth_authorization_code', tokens } },
      { transport },
      AbortSignal.timeout(10_000),
    ).catch((e: unknown) => e);
    expect((error as McpError).code).toBe('auth');
    expect((error as McpError).message).toContain('Reconnect');
    expect(memory.log.expired).toBe(1);
    expect(memory.state.grant).toBeNull();
  });

  it('uses a token another process refreshed meanwhile instead of refreshing again', async () => {
    stub = await startPmsMcpStub({ oauth: {} });
    const { client, grant } = await signIn(stub);
    const fresh = { accessToken: 'fresh', refreshToken: 'r2', expiresAt: Date.now() + 3_600_000 };
    const memory = memoryStore({ client, grant: fresh });
    const tokens = createMcpOAuthTokenSource({
      key: 'mcp_e',
      state: { client, grant: { ...grant, expiresAt: 0 } },
      store: memory.store,
      transport,
      allowPrivate: true,
      now: () => Date.now(),
    });
    expect(await tokens.accessToken(AbortSignal.timeout(1000))).toBe('fresh');
    expect(memory.log.saves).toBe(0);
  });
});

describe('tools/list_changed', () => {
  it('reports the notice once per session when a streamed answer carries it', async () => {
    stub = await startPmsMcpStub({ sse: true, listChanged: true });
    let notices = 0;
    await callMcpTool(
      { url: stub.url, auth: { kind: 'none' } },
      { transport, onToolsListChanged: () => (notices += 1) },
      {
        name: 'get_availability',
        args: { unit: 'Hoxton 1.02', from: '2026-12-10', to: '2026-12-12' },
        idempotencyKey: 'run_x:check:2',
        signal: AbortSignal.timeout(10_000),
      },
    );
    expect(notices).toBe(1);
  });
});

describe('helpers', () => {
  it('computes the S256 challenge of RFC 7636 appendix B', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
    const pair = createPkcePair();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newOAuthState()).not.toBe(newOAuthState());
  });

  it('reads the parameters of a Bearer challenge', () => {
    expect(
      wwwAuthenticateParams(
        'Bearer error="invalid_token", resource_metadata="https://a.example/.well-known/oauth-protected-resource", scope="a b"',
      ),
    ).toEqual({
      error: 'invalid_token',
      resource_metadata: 'https://a.example/.well-known/oauth-protected-resource',
      scope: 'a b',
    });
    expect(wwwAuthenticateParams(undefined)).toEqual({});
    expect(wwwAuthenticateParams('Bearer a.b-c = x,d="\\"q\\"",=e,A.B-C=y')).toEqual({
      'a.b-c': 'x',
      d: '"q"',
    });
    // A long name without a value is read once.
    const t0 = performance.now();
    expect(wwwAuthenticateParams(`Bearer ${'a'.repeat(100_000)} scope="a"`)).toEqual({
      scope: 'a',
    });
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('builds the authorisation URL with PKCE, state and resource', () => {
    const url = new URL(
      mcpAuthorizationUrl({
        authorizationEndpoint: 'https://idp.example/authorize?tenant=1',
        clientId: 'c',
        redirectUri: REDIRECT,
        state: 'st',
        codeChallenge: 'ch',
        scope: 'pms.read',
        resource: 'https://mcp.example/mcp',
      }),
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tenant: '1',
      response_type: 'code',
      client_id: 'c',
      redirect_uri: REDIRECT,
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      resource: 'https://mcp.example/mcp',
      scope: 'pms.read',
    });
  });
});
