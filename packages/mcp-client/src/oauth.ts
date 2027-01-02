// OAuth sign-in for outbound MCP connections (D-300, D-301; MCP 2025-06-18 "Authorization"):
// discovery of the authorisation server (RFC 9728 protected resource metadata from the 401
// `WWW-Authenticate` header or the well-known URL, then RFC 8414 or OpenID Connect metadata),
// dynamic client registration (RFC 7591), authorisation code with PKCE (S256, RFC 7636) and the
// resource indicator (RFC 8707), the code exchange and refreshing the access token.
//
// Every request goes through the caller's McpTransport (the SSRF guard: every resolved address
// checked and pinned, no redirects, bounded time and size), and every endpoint a server names is
// checked with checkMcpUrl before Weir sends anything to it or the admin's browser goes there.
// Messages are fixed copy: never a token, a code or the server's own words.
//
// The token source refreshes an access token when it has expired or when the MCP server refused
// it (401), once per connection at a time: callers in this process share one refresh, and the
// store holds the connection's lock across processes, so a rotated refresh token is used once.

import { createHash, randomBytes } from 'node:crypto';
import {
  MCP_CONNECTION_COPY,
  type McpOAuthSignInCredentials,
  type McpOAuthTokenAuthMethod,
} from '@weir/schemas';
import { z } from 'zod';
import { McpError } from './errors';
import type { McpHttpResponse, McpTransport } from './transport';
import { checkMcpUrl } from './url';

export const MCP_OAUTH_COPY = {
  noMetadata:
    'The server does not say where to sign in (no OAuth metadata), so Weir can’t sign in to it. Choose another kind of authentication.',
  serverMetadata: 'The authorisation server’s metadata could not be read.',
  issuer: 'The authorisation server’s metadata names another issuer, so Weir did not use it.',
  resource: 'The server’s OAuth metadata is for another address, so Weir did not use it.',
  pkce: 'The authorisation server does not support PKCE with S256, which Weir requires.',
  endpoint: 'The authorisation server names an address Weir can’t use.',
  noRegistration:
    'This server does not let Weir register itself. Enter a client ID and secret from the server’s administrator.',
  registration: 'The authorisation server refused to register Weir as a client.',
  exchange: MCP_CONNECTION_COPY.signInRefused,
  token: 'The authorisation server did not return an access token Weir can use.',
  signInNeeded: MCP_CONNECTION_COPY.signInNeeded,
  signInExpired: MCP_CONNECTION_COPY.signInExpired,
} as const;

/** What the authorisation server publishes (RFC 8414), checked. */
export interface McpAuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  tokenAuthMethods: readonly string[] | null;
}

/** Where and how to sign in to one MCP server. */
export interface McpAuthorizationDiscovery {
  /** The resource indicator to send (RFC 8707): the MCP server's canonical URL. */
  resource: string;
  /** The scope the server asked for (WWW-Authenticate) or lists (resource metadata); or null. */
  scope: string | null;
  server: McpAuthorizationServerMetadata;
}

/** The client Weir uses at a token endpoint. `secret` is a secret: never log or return it. */
export interface McpOAuthClient {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string | undefined;
  authMethod: McpOAuthTokenAuthMethod;
  resource: string;
  scope?: string | undefined;
}

/** Tokens from the authorisation server. Secrets: never log or return them. */
export interface McpOAuthGrant {
  accessToken: string;
  refreshToken?: string | undefined;
  /** Epoch milliseconds; null when the server gave no lifetime (used until refused). */
  expiresAt: number | null;
}

/** How OAuth requests go out. */
export interface McpOAuthHttp {
  transport: McpTransport;
  signal: AbortSignal;
  /** WEIR_MCP_ALLOW_PRIVATE (development only): http and private addresses allowed. */
  allowPrivate: boolean;
}

const HEADER_SAFE = /^[\x21-\x7e]+$/;
const MAX_TOKEN_CHARS = 16_000;

const json = (response: McpHttpResponse): unknown => {
  try {
    return JSON.parse(response.body) as unknown;
  } catch {
    return undefined;
  }
};

const strings = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : null;

/** The URL, normalised, when the SSRF guard allows it; otherwise null. */
function usableUrl(raw: unknown, allowPrivate: boolean): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (checkMcpUrl(raw, { allowPrivate })) return null;
  return new URL(raw.trim()).toString();
}

const withoutTrailingSlash = (value: string) => value.replace(/\/+$/, '');

// ---------------------------------------------------------------------------------------------
// WWW-Authenticate (RFC 9110 §11.6.1, RFC 6750 §3, RFC 9728 §5.1)

/**
 * The auth-params of a `WWW-Authenticate` header, by lower-case name (the first of each). Quoted
 * values are unescaped. Enough for `resource_metadata`, `scope` and `error` of a Bearer challenge.
 */
export function wwwAuthenticateParams(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  // A name is read from its first character only, so a long header is read once.
  const param = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\s*=\s*("((?:[^"\\]|\\.)*)"|[^\s,"]+)/g;
  for (const match of header.matchAll(param)) {
    const name = (match[1] ?? '').toLowerCase();
    if (name in out) continue;
    out[name] = match[3] !== undefined ? match[3].replace(/\\(.)/g, '$1') : (match[2] ?? '');
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Discovery

const protectedResourceSchema = z.object({
  resource: z.string().optional(),
  authorization_servers: z.array(z.string()).min(1),
  scopes_supported: z.array(z.string()).optional(),
});

const metadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  token_endpoint_auth_methods_supported: z.unknown().optional(),
  code_challenge_methods_supported: z.unknown().optional(),
});

async function getJson(url: string, http: McpOAuthHttp): Promise<unknown | null> {
  const response = await http.transport.send({
    method: 'GET',
    url: new URL(url),
    headers: { accept: 'application/json', 'user-agent': 'Weir' },
    signal: http.signal,
  });
  if (response.status !== 200) return null;
  return json(response) ?? null;
}

/** The well-known URL of `base` with `suffix` inserted before its path (RFC 8414 §3.1). */
function wellKnown(base: URL, suffix: string, keepPath = true): string {
  const path = keepPath && base.pathname !== '/' ? withoutTrailingSlash(base.pathname) : '';
  return `${base.origin}/.well-known/${suffix}${path}`;
}

/** RFC 8414 and OpenID Connect metadata URLs of an issuer, in the order the MCP spec gives. */
function metadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  if (url.pathname === '/' || url.pathname === '') {
    return [
      wellKnown(url, 'oauth-authorization-server', false),
      wellKnown(url, 'openid-configuration', false),
    ];
  }
  return [
    wellKnown(url, 'oauth-authorization-server'),
    wellKnown(url, 'openid-configuration'),
    `${withoutTrailingSlash(url.toString())}/.well-known/openid-configuration`,
  ];
}

async function authorizationServerMetadata(
  issuer: string,
  http: McpOAuthHttp,
): Promise<McpAuthorizationServerMetadata | null> {
  let mismatch = false;
  for (const url of metadataUrls(issuer)) {
    const parsed = metadataSchema.safeParse(await getJson(url, http));
    if (!parsed.success) continue;
    const meta = parsed.data;
    // RFC 8414 §3.3: the issuer must be the one asked for, or the metadata is not trusted.
    if (withoutTrailingSlash(meta.issuer) !== withoutTrailingSlash(issuer)) {
      mismatch = true;
      continue;
    }
    const authorizationEndpoint = usableUrl(meta.authorization_endpoint, http.allowPrivate);
    const tokenEndpoint = usableUrl(meta.token_endpoint, http.allowPrivate);
    if (!authorizationEndpoint || !tokenEndpoint) {
      throw new McpError('auth', MCP_OAUTH_COPY.endpoint, { retryable: false });
    }
    const challenge = strings(meta.code_challenge_methods_supported);
    if (challenge && !challenge.includes('S256')) {
      throw new McpError('auth', MCP_OAUTH_COPY.pkce, { retryable: false });
    }
    const registration =
      meta.registration_endpoint === undefined
        ? null
        : usableUrl(meta.registration_endpoint, http.allowPrivate);
    return {
      issuer: meta.issuer,
      authorizationEndpoint,
      tokenEndpoint,
      registrationEndpoint: registration,
      tokenAuthMethods: strings(meta.token_endpoint_auth_methods_supported),
    };
  }
  if (mismatch) throw new McpError('auth', MCP_OAUTH_COPY.issuer, { retryable: false });
  return null;
}

/** Whether `resource` names the MCP server at `mcpUrl` (same origin, a path at or above it). */
function resourceCovers(resource: string, mcpUrl: URL): boolean {
  let parsed: URL;
  try {
    parsed = new URL(resource);
  } catch {
    return false;
  }
  if (parsed.origin !== mcpUrl.origin || parsed.search !== '' || parsed.hash !== '') return false;
  const base = withoutTrailingSlash(parsed.pathname);
  const path = withoutTrailingSlash(mcpUrl.pathname);
  return base === '' || path === base || path.startsWith(`${base}/`);
}

/**
 * Finds where to sign in to the MCP server at `mcpUrl`: an unauthenticated `initialize` for the
 * 401's `WWW-Authenticate`, the protected resource metadata it names (or the well-known URLs),
 * then the first authorisation server's metadata. A server without resource metadata is tried as
 * its own authorisation server (MCP 2025-03-26). Throws McpError (`auth` for a server that cannot
 * be signed in to, transport codes for network failures).
 */
export async function discoverMcpAuthorization(
  mcpUrl: string,
  http: McpOAuthHttp,
): Promise<McpAuthorizationDiscovery> {
  const target = new URL(mcpUrl);
  const probe = await http.transport.send({
    method: 'POST',
    url: target,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': 'Weir',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'weir', title: 'Weir', version: '1.0.0' },
      },
    }),
    signal: http.signal,
    done: () => true,
  });
  const challenge =
    probe.status === 401 ? wwwAuthenticateParams(probe.headers['www-authenticate']) : {};

  const candidates = [
    ...(challenge.resource_metadata
      ? [usableUrl(challenge.resource_metadata, http.allowPrivate)]
      : []),
    wellKnown(target, 'oauth-protected-resource'),
    wellKnown(target, 'oauth-protected-resource', false),
  ].filter((url): url is string => url !== null);

  let resourceMeta: z.infer<typeof protectedResourceSchema> | null = null;
  for (const url of [...new Set(candidates)]) {
    const parsed = protectedResourceSchema.safeParse(await getJson(url, http));
    if (parsed.success) {
      resourceMeta = parsed.data;
      break;
    }
  }

  let resource = target.toString();
  let issuer: string;
  if (resourceMeta) {
    // RFC 9728 §3.3: metadata for another resource is not used (it could send tokens elsewhere).
    if (resourceMeta.resource !== undefined) {
      if (!resourceCovers(resourceMeta.resource, target)) {
        throw new McpError('auth', MCP_OAUTH_COPY.resource, { retryable: false });
      }
      resource = resourceMeta.resource;
    }
    const first = usableUrl(resourceMeta.authorization_servers[0], http.allowPrivate);
    if (!first) throw new McpError('auth', MCP_OAUTH_COPY.endpoint, { retryable: false });
    issuer = first;
  } else {
    issuer = target.origin;
  }

  const server = await authorizationServerMetadata(issuer, http);
  if (!server) {
    throw new McpError(
      'auth',
      resourceMeta ? MCP_OAUTH_COPY.serverMetadata : MCP_OAUTH_COPY.noMetadata,
      {
        retryable: false,
      },
    );
  }
  const scope =
    challenge.scope?.trim() ||
    (resourceMeta?.scopes_supported?.length ? resourceMeta.scopes_supported.join(' ') : '') ||
    null;
  return { resource, scope, server };
}

// ---------------------------------------------------------------------------------------------
// Client registration (RFC 7591)

/** The token endpoint authentication Weir uses with a secret, from what the server supports. */
export function chooseTokenAuthMethod(
  supported: readonly string[] | null,
  hasSecret: boolean,
): McpOAuthTokenAuthMethod {
  if (!hasSecret) return 'none';
  // RFC 8414 §2: the default is client_secret_basic.
  const methods = supported ?? ['client_secret_basic'];
  if (methods.includes('client_secret_basic')) return 'client_secret_basic';
  if (methods.includes('client_secret_post')) return 'client_secret_post';
  return 'client_secret_basic';
}

const registrationSchema = z.object({
  client_id: z.string().min(1).max(300).regex(HEADER_SAFE),
  client_secret: z.string().min(1).max(4000).optional(),
  token_endpoint_auth_method: z.string().optional(),
});

/** A client Weir registered with the authorisation server. */
export interface McpRegisteredClient {
  clientId: string;
  clientSecret?: string | undefined;
  authMethod: McpOAuthTokenAuthMethod;
}

/**
 * Registers Weir as a client (RFC 7591): a confidential client for the authorisation code and
 * refresh token grants with one redirect URI. Throws McpError `auth` when the server offers no
 * registration or refuses it.
 */
export async function registerMcpClient(
  server: McpAuthorizationServerMetadata,
  request: { redirectUri: string; scope: string | null },
  http: McpOAuthHttp,
): Promise<McpRegisteredClient> {
  if (!server.registrationEndpoint) {
    throw new McpError('auth', MCP_OAUTH_COPY.noRegistration, { retryable: false });
  }
  const methods = server.tokenAuthMethods ?? ['client_secret_basic'];
  const wanted: McpOAuthTokenAuthMethod = methods.includes('client_secret_basic')
    ? 'client_secret_basic'
    : methods.includes('client_secret_post')
      ? 'client_secret_post'
      : methods.includes('none')
        ? 'none'
        : 'client_secret_basic';
  const response = await http.transport.send({
    method: 'POST',
    url: new URL(server.registrationEndpoint),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'Weir',
    },
    body: JSON.stringify({
      client_name: 'Weir',
      redirect_uris: [request.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: wanted,
      ...(request.scope ? { scope: request.scope } : {}),
    }),
    signal: http.signal,
  });
  if (response.status >= 500 || response.status === 429) {
    throw new McpError('http_status', `The authorisation server answered ${response.status}.`, {
      retryable: true,
      status: response.status,
    });
  }
  const parsed = registrationSchema.safeParse(json(response));
  if (response.status < 200 || response.status >= 300 || !parsed.success) {
    throw new McpError('auth', MCP_OAUTH_COPY.registration, {
      retryable: false,
      status: response.status,
    });
  }
  const method = parsed.data.token_endpoint_auth_method;
  const authMethod: McpOAuthTokenAuthMethod =
    method === 'none' || method === 'client_secret_basic' || method === 'client_secret_post'
      ? method
      : wanted;
  const secret = parsed.data.client_secret;
  return {
    clientId: parsed.data.client_id,
    ...(secret ? { clientSecret: secret } : {}),
    // A secret method without a secret cannot authenticate; send the client ID alone then.
    authMethod: secret ? authMethod : 'none',
  };
}

// ---------------------------------------------------------------------------------------------
// Authorisation request (PKCE, state, resource)

const base64url = (bytes: Buffer) => bytes.toString('base64url');

/** A PKCE verifier (32 random bytes) and its S256 challenge (RFC 7636 §4). */
export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: pkceChallenge(verifier) };
}

/** The S256 challenge of a verifier. */
export const pkceChallenge = (verifier: string) =>
  base64url(createHash('sha256').update(verifier).digest());

/** A random `state` (32 bytes). */
export const newOAuthState = () => base64url(randomBytes(32));

/** The URL the admin's browser goes to: authorisation code with PKCE, state and resource. */
export function mcpAuthorizationUrl(request: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope: string | null;
  resource: string;
}): string {
  const url = new URL(request.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', request.clientId);
  url.searchParams.set('redirect_uri', request.redirectUri);
  url.searchParams.set('state', request.state);
  url.searchParams.set('code_challenge', request.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('resource', request.resource);
  if (request.scope) url.searchParams.set('scope', request.scope);
  return url.toString();
}

// ---------------------------------------------------------------------------------------------
// Token endpoint

const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(MAX_TOKEN_CHARS),
  token_type: z.string().optional(),
  expires_in: z.number().nonnegative().optional(),
  refresh_token: z.string().min(1).max(MAX_TOKEN_CHARS).optional(),
});

/** Seconds of an access token's lifetime that are not trusted (clock skew, slow answers). */
export const MCP_OAUTH_EXPIRY_SKEW_MS = 60_000;

async function tokenRequest(
  client: McpOAuthClient,
  params: Record<string, string>,
  http: McpOAuthHttp & { now: () => number },
  refused: string,
): Promise<McpOAuthGrant> {
  const form = new URLSearchParams({ ...params, resource: client.resource });
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
    'user-agent': 'Weir',
  };
  if (client.authMethod === 'client_secret_basic' && client.clientSecret !== undefined) {
    // RFC 6749 §2.3.1: both parts form-encoded before base64.
    const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`;
    headers.authorization = `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`;
  } else {
    form.set('client_id', client.clientId);
    if (client.authMethod === 'client_secret_post' && client.clientSecret !== undefined) {
      form.set('client_secret', client.clientSecret);
    }
  }
  if (checkMcpUrl(client.tokenEndpoint, { allowPrivate: http.allowPrivate })) {
    throw new McpError('auth', MCP_OAUTH_COPY.endpoint, { retryable: false });
  }
  const response = await http.transport.send({
    method: 'POST',
    url: new URL(client.tokenEndpoint),
    headers,
    body: form.toString(),
    signal: http.signal,
  });
  if (response.status >= 500 || response.status === 429) {
    throw new McpError('http_status', `The token endpoint answered ${response.status}.`, {
      retryable: true,
      status: response.status,
    });
  }
  if (response.status < 200 || response.status >= 300) {
    // 400 invalid_grant, invalid_client and the like, 401, 403: this grant will not work again.
    throw new McpError('auth', refused, { retryable: false, status: response.status });
  }
  const parsed = tokenResponseSchema.safeParse(json(response));
  if (
    !parsed.success ||
    !HEADER_SAFE.test(parsed.data.access_token) ||
    (parsed.data.token_type !== undefined && parsed.data.token_type.toLowerCase() !== 'bearer')
  ) {
    throw new McpError('protocol', MCP_OAUTH_COPY.token, { retryable: false });
  }
  const { access_token, refresh_token, expires_in } = parsed.data;
  return {
    accessToken: access_token,
    ...(refresh_token ? { refreshToken: refresh_token } : {}),
    expiresAt: expires_in === undefined ? null : http.now() + Math.round(expires_in * 1000),
  };
}

/** Exchanges the authorisation code (with the PKCE verifier) for tokens. */
export function exchangeMcpAuthorizationCode(
  client: McpOAuthClient,
  request: { code: string; codeVerifier: string; redirectUri: string },
  http: McpOAuthHttp & { now: () => number },
): Promise<McpOAuthGrant> {
  return tokenRequest(
    client,
    {
      grant_type: 'authorization_code',
      code: request.code,
      code_verifier: request.codeVerifier,
      redirect_uri: request.redirectUri,
    },
    http,
    MCP_OAUTH_COPY.exchange,
  );
}

/**
 * Uses the refresh token for a new access token. A server that does not rotate refresh tokens
 * answers without one, and the old one stays in use.
 */
export async function refreshMcpGrant(
  client: McpOAuthClient,
  refreshToken: string,
  http: McpOAuthHttp & { now: () => number },
): Promise<McpOAuthGrant> {
  const grant = await tokenRequest(
    client,
    {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      ...(client.scope ? { scope: client.scope } : {}),
    },
    http,
    MCP_OAUTH_COPY.signInExpired,
  );
  return { ...grant, refreshToken: grant.refreshToken ?? refreshToken };
}

// ---------------------------------------------------------------------------------------------
// Token source (D-301)

/** Access tokens for one connection's requests. */
export interface McpOAuthTokenSource {
  /** A usable access token: the stored one, or a new one when it has expired. */
  accessToken(signal: AbortSignal): Promise<string>;
  /** A new access token after the server refused `rejected` (401). */
  refresh(rejected: string, signal: AbortSignal): Promise<string>;
}

/** The connection's client and tokens as stored now. */
export interface McpOAuthState {
  client: McpOAuthClient | null;
  grant: McpOAuthGrant | null;
}

/** What a locked refresh decided: save new tokens, or record that the sign-in expired. */
export interface McpOAuthLockedResult<T> {
  value: T;
  /** New tokens to seal and save. */
  save?: McpOAuthGrant;
  /** The authorisation server refused the refresh: drop the tokens, mark the connection failed. */
  expired?: true;
}

/** Where a connection's tokens live (core and the engine keep them in `mcp_connections`). */
export interface McpOAuthStore {
  /**
   * Runs `fn` with the state as stored now, holding the connection's lock so no other process
   * refreshes it meanwhile, and applies what it returns.
   */
  locked<T>(fn: (state: McpOAuthState) => Promise<McpOAuthLockedResult<T>>): Promise<T>;
}

type RefreshOutcome = { grant: McpOAuthGrant } | { error: McpError };

/** Refreshes in flight in this process, by connection: callers share one. */
const refreshing = new Map<string, Promise<RefreshOutcome>>();

/** How long one refresh may take (the transport's own limits still apply). */
export const MCP_OAUTH_REFRESH_TIMEOUT_MS = 20_000;

/** Whether an access token can still be used (its lifetime, less the skew, has not run out). */
const usable = (grant: McpOAuthGrant, now: number): boolean =>
  grant.expiresAt === null || grant.expiresAt - MCP_OAUTH_EXPIRY_SKEW_MS > now;

/**
 * A token source over `store`, starting from the state the caller already opened. `key` names the
 * connection (single flight); `now` is the caller's clock (the engine passes its injected one).
 */
export function createMcpOAuthTokenSource(options: {
  key: string;
  state: McpOAuthState;
  store: McpOAuthStore;
  transport: McpTransport;
  allowPrivate: boolean;
  now: () => number;
}): McpOAuthTokenSource {
  let grant = options.state.grant;
  const signInNeeded = () =>
    new McpError('auth', MCP_OAUTH_COPY.signInNeeded, { retryable: false });

  const refreshOnce = (stale: string): Promise<RefreshOutcome> => {
    const running = refreshing.get(options.key);
    if (running) return running;
    const flight = options.store
      .locked<RefreshOutcome>(async (latest) => {
        const expired = () =>
          new McpError('auth', MCP_OAUTH_COPY.signInExpired, { retryable: false });
        // Another process found the sign-in expired meanwhile.
        if (!latest.grant) return { value: { error: expired() } };
        // Another caller or process refreshed meanwhile: use its token.
        if (latest.grant.accessToken !== stale && usable(latest.grant, options.now())) {
          return { value: { grant: latest.grant } };
        }
        if (!latest.grant.refreshToken || !latest.client) {
          return { value: { error: expired() }, expired: true };
        }
        try {
          const next = await refreshMcpGrant(latest.client, latest.grant.refreshToken, {
            transport: options.transport,
            allowPrivate: options.allowPrivate,
            signal: AbortSignal.timeout(MCP_OAUTH_REFRESH_TIMEOUT_MS),
            now: options.now,
          });
          return { value: { grant: next }, save: next };
        } catch (error) {
          if (error instanceof McpError && error.code === 'auth') {
            return { value: { error }, expired: true };
          }
          if (error instanceof McpError) return { value: { error } };
          if (error instanceof Error && error.name === 'TimeoutError') {
            return {
              value: {
                error: new McpError('timeout', 'The token endpoint did not answer in time.', {
                  retryable: true,
                }),
              },
            };
          }
          throw error;
        }
      })
      .finally(() => refreshing.delete(options.key));
    refreshing.set(options.key, flight);
    return flight;
  };

  const settle = (outcome: RefreshOutcome): string => {
    if ('error' in outcome) throw outcome.error;
    grant = outcome.grant;
    return outcome.grant.accessToken;
  };

  return {
    async accessToken() {
      if (!grant) throw signInNeeded();
      if (usable(grant, options.now())) return grant.accessToken;
      return settle(await refreshOnce(grant.accessToken));
    },
    async refresh(rejected) {
      return settle(await refreshOnce(rejected));
    },
  };
}

/** A token source that only hands out the stored access token (previews without a store). */
export function storedMcpOAuthTokens(grant: McpOAuthGrant | null): McpOAuthTokenSource {
  return {
    async accessToken() {
      if (!grant) throw new McpError('auth', MCP_OAUTH_COPY.signInNeeded, { retryable: false });
      return grant.accessToken;
    },
    async refresh() {
      throw new McpError('auth', MCP_OAUTH_COPY.signInExpired, { retryable: false });
    },
  };
}

/** The client and tokens of stored OAuth (sign in) credentials, for a token source. */
export function mcpOAuthStateOf(credentials: McpOAuthSignInCredentials): McpOAuthState {
  const { server, client, grant } = credentials;
  return {
    client:
      server && client
        ? {
            tokenEndpoint: server.tokenEndpoint,
            clientId: client.id,
            clientSecret: client.secret,
            authMethod: client.authMethod,
            resource: server.resource,
            scope: server.scope,
          }
        : null,
    grant: grant
      ? {
          accessToken: grant.accessToken,
          refreshToken: grant.refreshToken,
          expiresAt: grant.expiresAt,
        }
      : null,
  };
}

/** The stored credentials with `grant` (new tokens), or without any (`null`: sign-in expired). */
export function withMcpOAuthGrant(
  credentials: McpOAuthSignInCredentials,
  grant: McpOAuthGrant | null,
): McpOAuthSignInCredentials {
  const { grant: _old, ...rest } = credentials;
  if (!grant) return rest;
  return {
    ...rest,
    grant: {
      accessToken: grant.accessToken,
      ...(grant.refreshToken ? { refreshToken: grant.refreshToken } : {}),
      expiresAt: grant.expiresAt,
    },
  };
}
