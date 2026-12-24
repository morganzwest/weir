// A stub PMS MCP server (T7.10): Streamable HTTP (MCP 2025-06-18) with two tools, for the MCP
// connector tests and the demo. `get_availability` is read-only; `create_hold` is destructive and
// honours Weir's side-effect key (`_meta["ai.weirlabs/idempotency-key"]`): a repeat with the same
// key returns the first hold. Optional bearer token, optional server-sent event answers.
//
// With `oauth` it is also its own OAuth authorisation server (D-300, D-301): protected resource
// metadata (RFC 9728) named by the 401's WWW-Authenticate, authorisation server metadata
// (RFC 8414), dynamic client registration (RFC 7591), an authorisation endpoint that consents at
// once (code + PKCE S256 + resource), and a token endpoint with refresh token rotation. With
// `listChanged`, streamed tools/call answers carry `notifications/tools/list_changed` first (D-303).
//
// Uses Node built-ins only and erasable TypeScript, so it also runs directly for the demo:
//   node packages/testing/src/pms-mcp-stub.ts            (Node 22.18+ strips the types)
// with PMS_MCP_PORT (default 4319), PMS_MCP_HOST (default 127.0.0.1) and PMS_MCP_TOKEN.

import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pathToFileURL } from 'node:url';

export interface PmsMcpStubOptions {
  port?: number;
  host?: string;
  /** When set, requests need `Authorization: Bearer <token>`. */
  token?: string;
  /** Answer requests as a server-sent event stream instead of JSON. */
  sse?: boolean;
  /** Be an OAuth authorisation server too; MCP requests then need one of its access tokens. */
  oauth?: PmsMcpStubOAuthOptions;
  /** Streamed tools/call answers start with `notifications/tools/list_changed`. */
  listChanged?: boolean;
}

export interface PmsMcpStubOAuthOptions {
  /** Seconds an access token lives (default 3600). */
  accessTokenSeconds?: number;
  /** A refresh hands out a new refresh token and refuses the old one (default true). */
  rotateRefreshTokens?: boolean;
  /** Offer dynamic client registration (default true). */
  registration?: boolean;
  /** A client the server's administrator made, for a pasted client ID and secret. */
  client?: { id: string; secret: string };
  /** Scopes the protected resource metadata lists (default `pms.read`). */
  scopes?: string[];
}

/** The authorisation server side of the stub (with `oauth`). */
export interface PmsMcpOAuthControl {
  issuer: string;
  /** Clients registered dynamically. */
  registrations: number;
  /** Token requests by grant type and whether they were answered with tokens. */
  tokenRequests: { grant: string; ok: boolean }[];
  /** Follows an authorisation URL as a browser whose user consents: the redirect it answers. */
  authorize(url: string): Promise<URL>;
  /** Access tokens issued so far stop working (the next MCP request gets 401). */
  revokeAccessTokens(): void;
  /** Refresh tokens issued so far stop working too (the next refresh gets invalid_grant). */
  revokeRefreshTokens(): void;
}

/** One tools/call the stub received: the tool, the idempotency key and the argument names. */
export interface PmsMcpCall {
  tool: string;
  idempotencyKey: string | null;
  args: Record<string, unknown>;
}

export interface PmsMcpStub {
  url: string;
  port: number;
  calls: PmsMcpCall[];
  /** With `oauth`: the authorisation server's controls. */
  oauth?: PmsMcpOAuthControl;
  close(): Promise<void>;
}

export const PMS_MCP_TOOLS = [
  {
    name: 'get_availability',
    title: 'Get availability',
    description: 'Lists the apartments free for every night between two dates.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', format: 'date', description: 'First night (YYYY-MM-DD)' },
        to: { type: 'string', format: 'date', description: 'Departure date (YYYY-MM-DD)' },
        guests: { type: 'integer', description: 'Number of guests' },
        building: {
          type: 'string',
          enum: ['Shoreditch', 'Old Street', 'Hoxton'],
          description: 'Only this building',
        },
      },
      required: ['from', 'to'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', format: 'date' },
        to: { type: 'string', format: 'date' },
        nights: { type: 'integer' },
        count: { type: 'integer' },
        units: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              unit: { type: 'string' },
              building: { type: 'string' },
              beds: { type: 'integer' },
              ratePence: { type: 'integer' },
            },
          },
        },
      },
      required: ['from', 'to', 'nights', 'count', 'units'],
    },
    annotations: { title: 'Get availability', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_hold',
    title: 'Create hold',
    description: 'Holds an apartment for the given dates for 30 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        unit: { type: 'string', description: 'Apartment, for example Hoxton 1.02' },
        from: { type: 'string', format: 'date' },
        to: { type: 'string', format: 'date' },
      },
      required: ['unit', 'from', 'to'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        holdId: { type: 'string' },
        unit: { type: 'string' },
        from: { type: 'string', format: 'date' },
        to: { type: 'string', format: 'date' },
        status: { type: 'string', enum: ['held'] },
      },
      required: ['holdId', 'unit', 'from', 'to', 'status'],
    },
    annotations: { title: 'Create hold', readOnlyHint: false, destructiveHint: true },
  },
] as const;

const UNITS = [
  { unit: 'Shoreditch 2.03', building: 'Shoreditch', beds: 2, ratePence: 18_500 },
  { unit: 'Shoreditch 4.12', building: 'Shoreditch', beds: 1, ratePence: 14_500 },
  { unit: 'Old Street 3.07', building: 'Old Street', beds: 3, ratePence: 24_000 },
  { unit: 'Old Street 6.01', building: 'Old Street', beds: 2, ratePence: 19_500 },
  { unit: 'Hoxton 1.02', building: 'Hoxton', beds: 1, ratePence: 13_000 },
  { unit: 'Hoxton 4.06', building: 'Hoxton', beds: 2, ratePence: 17_500 },
] as const;

const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

type Json = Record<string, unknown>;

const toolResult = (structured: Json): Json => ({
  content: [{ type: 'text', text: JSON.stringify(structured) }],
  structuredContent: structured,
});
const toolError = (text: string): Json => ({ content: [{ type: 'text', text }], isError: true });

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

interface OAuthClient {
  id: string;
  secret: string | null;
  redirectUris: string[] | null;
}

interface OAuthCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  used: boolean;
}

/** The client a token request authenticates as (Basic header or form), or null. */
function tokenClient(
  req: IncomingMessage,
  form: URLSearchParams,
  clients: Map<string, OAuthClient>,
): OAuthClient | null {
  let id = form.get('client_id');
  let secret = form.get('client_secret');
  const basic = /^Basic (.+)$/i.exec(String(req.headers.authorization ?? ''));
  if (basic?.[1]) {
    const [rawId, rawSecret] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
    id = decodeURIComponent(rawId ?? '');
    secret = decodeURIComponent(rawSecret ?? '');
  }
  const client = id ? clients.get(id) : undefined;
  if (!client) return null;
  if (client.secret !== null && client.secret !== secret) return null;
  return client;
}

/** Starts the stub on `port` (0 = any free port). */
export async function startPmsMcpStub(options: PmsMcpStubOptions = {}): Promise<PmsMcpStub> {
  const calls: PmsMcpCall[] = [];
  const holds = new Map<string, Json>();
  const sessions = new Set<string>();

  const send = (
    res: ServerResponse,
    status: number,
    body: Json | null,
    extra: Json = {},
    notices: Json[] = [],
  ) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(extra)) headers[k] = String(v);
    if (body === null) {
      res.writeHead(status, headers).end();
      return;
    }
    if (options.sse && status === 200) {
      res.writeHead(200, { ...headers, 'content-type': 'text/event-stream' });
      for (const notice of notices)
        res.write(`event: message\ndata: ${JSON.stringify(notice)}\n\n`);
      res.write(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
      res.end();
      return;
    }
    res.writeHead(status, { ...headers, 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  /** OAuth endpoints always answer JSON (never an event stream). */
  const sendJson = (res: ServerResponse, status: number, body: Json) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const callTool = (name: string, args: Json, key: string | null): Json => {
    if (name === 'get_availability') {
      const { from, to, guests, building } = args;
      if (
        typeof from !== 'string' ||
        typeof to !== 'string' ||
        !DATE.test(from) ||
        !DATE.test(to)
      ) {
        return toolError('from and to must be dates (YYYY-MM-DD).');
      }
      const nights = Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);
      if (!(nights > 0)) return toolError('to must be after from.');
      const units = UNITS.filter(
        (u) =>
          (typeof building !== 'string' || u.building === building) &&
          (typeof guests !== 'number' || u.beds * 2 >= guests),
      ).map((u) => ({ ...u }));
      return toolResult({ from, to, nights, count: units.length, units });
    }
    if (name === 'create_hold') {
      const { unit, from, to } = args;
      if (typeof unit !== 'string' || !UNITS.some((u) => u.unit === unit)) {
        return toolError('Unknown unit.');
      }
      if (typeof from !== 'string' || typeof to !== 'string') {
        return toolError('from and to are required.');
      }
      const existing = key ? holds.get(key) : undefined;
      if (existing) return toolResult(existing);
      const hold = { holdId: `HOLD-${holds.size + 1001}`, unit, from, to, status: 'held' };
      holds.set(key ?? randomUUID(), hold);
      return toolResult(hold);
    }
    return toolError(`Unknown tool ${name}.`);
  };

  // The OAuth authorisation server (with `oauth`): clients, codes and tokens in memory.
  const oauth = options.oauth;
  let base = '';
  const clients = new Map<string, OAuthClient>();
  if (oauth?.client) {
    clients.set(oauth.client.id, {
      id: oauth.client.id,
      secret: oauth.client.secret,
      redirectUris: null,
    });
  }
  const codes = new Map<string, OAuthCode>();
  const accessTokens = new Map<string, number>();
  const refreshTokens = new Set<string>();
  const control = {
    issuer: '',
    registrations: 0,
    tokenRequests: [] as { grant: string; ok: boolean }[],
  };
  const issueTokens = (res: ServerResponse) => {
    const access = `at-${randomUUID()}`;
    const refresh = `rt-${randomUUID()}`;
    const seconds = oauth?.accessTokenSeconds ?? 3600;
    accessTokens.set(access, Date.now() + seconds * 1000);
    refreshTokens.add(refresh);
    return sendJson(res, 200, {
      access_token: access,
      token_type: 'Bearer',
      expires_in: seconds,
      refresh_token: refresh,
      scope: (oauth?.scopes ?? ['pms.read']).join(' '),
    });
  };
  const resourceMetadataUrl = () => `${base}/.well-known/oauth-protected-resource/mcp`;

  const handleOAuth = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query: URLSearchParams,
  ): Promise<boolean> => {
    if (!oauth) return false;
    if (
      req.method === 'GET' &&
      (path === '/.well-known/oauth-protected-resource/mcp' ||
        path === '/.well-known/oauth-protected-resource')
    ) {
      sendJson(res, 200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: oauth.scopes ?? ['pms.read'],
      });
      return true;
    }
    if (req.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      sendJson(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        ...(oauth.registration === false ? {} : { registration_endpoint: `${base}/register` }),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [
          'client_secret_basic',
          'client_secret_post',
          'none',
        ],
      });
      return true;
    }
    if (req.method === 'POST' && path === '/register' && oauth.registration !== false) {
      const body = JSON.parse(await readBody(req)) as Json;
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
      if (redirectUris.length === 0) {
        sendJson(res, 400, { error: 'invalid_redirect_uri' });
        return true;
      }
      const method = String(body.token_endpoint_auth_method ?? 'client_secret_basic');
      const client: OAuthClient = {
        id: `client-${randomUUID()}`,
        secret: method === 'none' ? null : `secret-${randomUUID()}`,
        redirectUris,
      };
      clients.set(client.id, client);
      control.registrations += 1;
      sendJson(res, 201, {
        client_id: client.id,
        ...(client.secret ? { client_secret: client.secret } : {}),
        token_endpoint_auth_method: method,
        redirect_uris: redirectUris,
      });
      return true;
    }
    if (req.method === 'GET' && path === '/authorize') {
      const client = clients.get(query.get('client_id') ?? '');
      const redirectUri = query.get('redirect_uri') ?? '';
      if (
        !client ||
        (client.redirectUris !== null && !client.redirectUris.includes(redirectUri)) ||
        query.get('response_type') !== 'code' ||
        query.get('code_challenge_method') !== 'S256' ||
        !query.get('code_challenge') ||
        query.get('resource') !== `${base}/mcp`
      ) {
        sendJson(res, 400, { error: 'invalid_request' });
        return true;
      }
      const code = `code-${randomUUID()}`;
      codes.set(code, {
        clientId: client.id,
        redirectUri,
        challenge: query.get('code_challenge') ?? '',
        resource: query.get('resource') ?? '',
        used: false,
      });
      const location = new URL(redirectUri);
      location.searchParams.set('code', code);
      location.searchParams.set('state', query.get('state') ?? '');
      res.writeHead(302, { location: location.toString() }).end();
      return true;
    }
    if (req.method === 'POST' && path === '/token') {
      const form = new URLSearchParams(await readBody(req));
      const grant = form.get('grant_type') ?? '';
      const client = tokenClient(req, form, clients);
      const refuse = (status: number, error: string) => {
        control.tokenRequests.push({ grant, ok: false });
        sendJson(res, status, { error });
        return true;
      };
      if (!client) return refuse(401, 'invalid_client');
      if (form.get('resource') !== `${base}/mcp`) return refuse(400, 'invalid_target');
      if (grant === 'authorization_code') {
        const code = codes.get(form.get('code') ?? '');
        if (
          !code ||
          code.used ||
          code.clientId !== client.id ||
          code.redirectUri !== form.get('redirect_uri') ||
          s256(form.get('code_verifier') ?? '') !== code.challenge
        ) {
          return refuse(400, 'invalid_grant');
        }
        code.used = true;
        control.tokenRequests.push({ grant, ok: true });
        issueTokens(res);
        return true;
      }
      if (grant === 'refresh_token') {
        const presented = form.get('refresh_token') ?? '';
        if (!refreshTokens.has(presented)) return refuse(400, 'invalid_grant');
        if (oauth.rotateRefreshTokens !== false) {
          refreshTokens.delete(presented);
          control.tokenRequests.push({ grant, ok: true });
          issueTokens(res);
          return true;
        }
        const access = `at-${randomUUID()}`;
        const seconds = oauth.accessTokenSeconds ?? 3600;
        accessTokens.set(access, Date.now() + seconds * 1000);
        control.tokenRequests.push({ grant, ok: true });
        sendJson(res, 200, { access_token: access, token_type: 'Bearer', expires_in: seconds });
        return true;
      }
      return refuse(400, 'unsupported_grant_type');
    }
    return false;
  };

  /** With `oauth`: a current access token of this authorisation server. */
  const oauthAllows = (header: string | undefined) => {
    const token = /^Bearer (.+)$/.exec(header ?? '')?.[1];
    const expires = token ? accessTokens.get(token) : undefined;
    return expires !== undefined && expires > Date.now();
  };

  const server = createServer(async (req, res) => {
    try {
      const [rawPath, rawQuery] = (req.url ?? '/').split('?');
      const path = rawPath ?? '/';
      if (path === '/health') return send(res, 200, { ok: true });
      if (await handleOAuth(req, res, path, new URLSearchParams(rawQuery ?? ''))) return;
      if (path !== '/mcp') return send(res, 404, { error: 'not found' });
      if (oauth && !oauthAllows(req.headers.authorization)) {
        return send(
          res,
          401,
          { error: 'unauthorised' },
          {
            'www-authenticate': `Bearer resource_metadata="${resourceMetadataUrl()}", scope="${(oauth.scopes ?? ['pms.read']).join(' ')}"`,
          },
        );
      }
      if (options.token && req.headers.authorization !== `Bearer ${options.token}`) {
        return send(res, 401, { error: 'unauthorised' });
      }
      if (req.method === 'DELETE') {
        sessions.delete(String(req.headers['mcp-session-id'] ?? ''));
        return send(res, 204, null);
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' });
      const message = JSON.parse(await readBody(req)) as Json;
      const { id, method } = message;
      const params = (message.params ?? {}) as Json;
      if (id === undefined) return send(res, 202, null);
      if (method === 'initialize') {
        const session = randomUUID();
        sessions.add(session);
        return send(
          res,
          200,
          {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'Stub PMS', version: '1.0.0' },
            },
          },
          { 'mcp-session-id': session },
        );
      }
      if (!sessions.has(String(req.headers['mcp-session-id'] ?? ''))) {
        return send(res, 404, { error: 'unknown session' });
      }
      if (method === 'tools/list') {
        return send(res, 200, { jsonrpc: '2.0', id, result: { tools: PMS_MCP_TOOLS } });
      }
      if (method === 'tools/call') {
        const name = String(params.name ?? '');
        const args = (params.arguments ?? {}) as Json;
        const meta = (params._meta ?? {}) as Json;
        const key =
          typeof meta['ai.weirlabs/idempotency-key'] === 'string'
            ? (meta['ai.weirlabs/idempotency-key'] as string)
            : null;
        calls.push({ tool: name, idempotencyKey: key, args });
        return send(
          res,
          200,
          { jsonrpc: '2.0', id, result: callTool(name, args, key) },
          {},
          options.listChanged
            ? [{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }]
            : [],
        );
      }
      return send(res, 200, {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: 'Method not found' },
      });
    } catch {
      send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
  });

  await new Promise<void>((resolve) =>
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve),
  );
  const { port } = server.address() as AddressInfo;
  const host = options.host ?? '127.0.0.1';
  base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
  control.issuer = base;
  const oauthControl: PmsMcpOAuthControl = {
    get issuer() {
      return control.issuer;
    },
    get registrations() {
      return control.registrations;
    },
    tokenRequests: control.tokenRequests,
    async authorize(url) {
      const response = await fetch(url, { redirect: 'manual' });
      const location = response.headers.get('location');
      if (response.status !== 302 || !location) {
        throw new Error(`The authorisation endpoint answered ${response.status}.`);
      }
      return new URL(location);
    },
    revokeAccessTokens() {
      accessTokens.clear();
    },
    revokeRefreshTokens() {
      refreshTokens.clear();
    },
  };
  return {
    url: `${base}/mcp`,
    port,
    calls,
    ...(oauth ? { oauth: oauthControl } : {}),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// Run directly: the demo's PMS MCP server.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stub = await startPmsMcpStub({
    port: Number(process.env.PMS_MCP_PORT ?? 4319),
    host: process.env.PMS_MCP_HOST ?? '127.0.0.1',
    ...(process.env.PMS_MCP_TOKEN ? { token: process.env.PMS_MCP_TOKEN } : {}),
  });
  process.stdout.write(`Stub PMS MCP server listening on ${stub.url}
`);
}
