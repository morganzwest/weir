// A small MCP client over Streamable HTTP (T7.10; MCP 2025-06-18 "Transports"). Each operation is
// one short session: `initialize`, `notifications/initialized`, the request, then a best-effort
// DELETE of the session. Stateless use keeps workers free of connection state and works with
// servers that keep no sessions. Answers may be JSON or a server-sent event stream; the stream is
// read only until the response to our request arrives.
//
// Credentials: none, a bearer token, an OAuth 2.0 client-credentials grant whose access token is
// cached in memory until shortly before it expires, or OAuth (sign in, D-300, D-301): a token
// source that refreshes the access token when it expires or when the server answers 401 (once per
// session). Tokens are never logged or returned.
//
// A `notifications/tools/list_changed` read in a streamed answer is reported to the caller
// (`onToolsListChanged`), which schedules a re-sync of the connection's tools (D-303).

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { McpError } from './errors';
import type { McpOAuthTokenSource } from './oauth';
import type { McpHttpRequest, McpTransport } from './transport';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];

/** `_meta` key that carries Weir's side-effect key (`runId:nodeId:firstAttempt`) on tools/call. */
export const IDEMPOTENCY_META_KEY = 'ai.weirlabs/idempotency-key';

export type McpAuth =
  | { kind: 'none' }
  | { kind: 'bearer'; token: string }
  | {
      kind: 'oauth_client_credentials';
      tokenUrl: string;
      clientId: string;
      clientSecret: string;
      scope?: string | undefined;
    }
  | { kind: 'oauth_authorization_code'; tokens: McpOAuthTokenSource };

export interface McpServer {
  url: string;
  auth: McpAuth;
}

export interface McpServerInfo {
  name: string;
  version: string;
  protocolVersion: string;
}

/** A tool as the server lists it (MCP `Tool`), checked loosely. */
export interface McpToolDefinition {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | undefined;
  annotations?: McpToolAnnotations | undefined;
}

export interface McpToolAnnotations {
  title?: string | undefined;
  readOnlyHint?: boolean | undefined;
  destructiveHint?: boolean | undefined;
  idempotentHint?: boolean | undefined;
  openWorldHint?: boolean | undefined;
}

/** What `tools/call` returned (MCP `CallToolResult`), before normalisation. */
export interface McpCallResult {
  content: unknown[];
  structuredContent?: Record<string, unknown> | undefined;
  isError: boolean;
}

export interface McpTokenCache {
  get(key: string): { token: string; expiresAt: number } | undefined;
  set(key: string, value: { token: string; expiresAt: number }): void;
}

export interface McpClientDeps {
  transport: McpTransport;
  /** For OAuth access tokens; defaults to a per-process map. */
  tokens?: McpTokenCache;
  /**
   * Who may reuse a cached OAuth token: callers pass the connection's ID, so a token is never
   * handed to another connection (or tenant) that names the same token URL and client ID.
   */
  tokenScope?: string;
  /** Clock for token expiry (engine code passes its injected clock). */
  now?: () => number;
  /** Called when the server says its tools changed (`notifications/tools/list_changed`, D-303). */
  onToolsListChanged?: () => void;
}

export const MCP_LIMITS = {
  /** Tools read from one server (tools/list pages are followed up to this many tools). */
  maxTools: 200,
  maxListPages: 10,
} as const;

const defaultTokens = new Map<string, { token: string; expiresAt: number }>();

// ---------------------------------------------------------------------------------------------
// Wire shapes

const annotationsSchema = z
  .object({
    title: z.string().max(200).optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .catch({});

const toolSchema = z.object({
  name: z.string().min(1).max(128),
  title: z.string().max(200).optional().catch(undefined),
  description: z.string().optional().catch(undefined),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional().catch(undefined),
  annotations: annotationsSchema.optional(),
});

const listResultSchema = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().optional(),
});

const initializeResultSchema = z.object({
  protocolVersion: z.string(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
  serverInfo: z.object({ name: z.string(), version: z.string() }).partial().optional(),
});

const callResultSchema = z.object({
  content: z.array(z.unknown()).optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().optional(),
});

const rpcResponseSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).nullable(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).partial().optional(),
});

// ---------------------------------------------------------------------------------------------
// Transport helpers

const protocolError = (message = 'The MCP server did not answer with valid MCP.') =>
  new McpError('protocol', message, { retryable: false, maybeApplied: true });

/** The JSON-RPC messages of a server-sent event stream (each `data:` block is one message). */
export function sseMessages(text: string): unknown[] {
  const out: unknown[] = [];
  for (const block of text.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data.trim() === '') continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // An incomplete trailing block, or a non-JSON event: ignored.
    }
  }
  return out;
}

const LIST_CHANGED = 'notifications/tools/list_changed';

/** Whether a server message among `messages` says the tool list changed. */
const saysToolsChanged = (messages: readonly unknown[]) =>
  messages.some(
    (m) =>
      typeof m === 'object' && m !== null && (m as { method?: unknown }).method === LIST_CHANGED,
  );

const responseFor = (messages: readonly unknown[], id: number) =>
  messages.find(
    (m) => typeof m === 'object' && m !== null && (m as { id?: unknown }).id === id,
  ) as unknown;

/**
 * The token cache key: the caller's scope (the connection) and a hash of every credential,
 * secret included, so only the same credentials of the same connection reuse a token. The key
 * holds no secret in clear.
 */
function tokenCacheKey(
  auth: Extract<McpAuth, { kind: 'oauth_client_credentials' }>,
  scope = '',
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([auth.tokenUrl, auth.clientId, auth.clientSecret, auth.scope ?? '']))
    .digest('hex');
  return `${scope}\n${digest}`;
}

async function accessToken(auth: McpAuth, deps: McpClientDeps, signal: AbortSignal) {
  if (auth.kind === 'none') return null;
  if (auth.kind === 'bearer') return auth.token;
  if (auth.kind === 'oauth_authorization_code') return auth.tokens.accessToken(signal);
  const now = deps.now?.() ?? Date.now();
  const tokens = deps.tokens ?? defaultTokens;
  const key = tokenCacheKey(auth, deps.tokenScope);
  const cached = tokens.get(key);
  if (cached && cached.expiresAt > now) return cached.token;
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: auth.clientId,
    client_secret: auth.clientSecret,
    ...(auth.scope ? { scope: auth.scope } : {}),
  }).toString();
  const response = await deps.transport.send({
    method: 'POST',
    url: new URL(auth.tokenUrl),
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': 'Weir',
    },
    body,
    signal,
  });
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new McpError('auth', 'The token endpoint refused the client ID or secret.', {
      retryable: false,
      status: response.status,
    });
  }
  if (response.status < 200 || response.status >= 300) {
    throw new McpError('http_status', `The token endpoint answered ${response.status}.`, {
      retryable: response.status >= 500 || response.status === 429,
      status: response.status,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body);
  } catch {
    throw protocolError('The token endpoint did not answer with JSON.');
  }
  const token = z
    .object({ access_token: z.string().min(1), expires_in: z.number().optional() })
    .safeParse(parsed);
  if (!token.success) throw protocolError('The token endpoint did not return an access token.');
  const lifetime = Math.max(0, (token.data.expires_in ?? 300) - 30) * 1000;
  tokens.set(key, { token: token.data.access_token, expiresAt: now + lifetime });
  return token.data.access_token;
}

/**
 * Node refuses to send a header holding a control character or anything outside Latin-1, and
 * throws a bare TypeError. Check first so the caller gets an McpError it can show. The token is
 * never echoed.
 */
const HEADER_UNSAFE = /[^\t\x20-\x7e\x80-\xff]/;

function assertHeaderSafe(token: string, kind: McpAuth['kind']): void {
  if (!HEADER_UNSAFE.test(token)) return;
  throw new McpError(
    'auth',
    kind === 'bearer'
      ? 'The token contains a line break or another character that cannot be sent. Replace the credentials, copying the token again as one line.'
      : 'The token endpoint returned an access token with a character that cannot be sent.',
    { retryable: false },
  );
}

interface Session {
  server: McpServerInfo;
  sessionId: string | undefined;
  request(
    method: string,
    params: Record<string, unknown>,
    extra?: Record<string, string>,
  ): Promise<unknown>;
  close(): Promise<void>;
}

async function openSession(
  server: McpServer,
  deps: McpClientDeps,
  signal: AbortSignal,
): Promise<Session> {
  const url = new URL(server.url);
  const { auth } = server;
  let token = await accessToken(auth, deps, signal);
  if (token !== null) assertHeaderSafe(token, auth.kind);
  let refreshed = false;
  let toolsChanged = false;
  let sessionId: string | undefined;
  let protocolVersion: string | undefined;
  let nextId = 1;

  const headers = (extra: Record<string, string> = {}) => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'user-agent': 'Weir',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
    ...extra,
  });

  /**
   * Sends one request. OAuth (sign in): a 401 gets one refreshed access token per session and the
   * request is sent again (the server refused it before acting on it).
   */
  const send = async (request: (headers: Record<string, string>) => McpHttpRequest) => {
    const response = await deps.transport.send(request(headers()));
    if (response.status !== 401 || auth.kind !== 'oauth_authorization_code' || refreshed) {
      return response;
    }
    refreshed = true;
    token = await auth.tokens.refresh(token ?? '', signal);
    assertHeaderSafe(token, auth.kind);
    return deps.transport.send(request(headers()));
  };

  const noticeToolsChanged = (messages: readonly unknown[]) => {
    if (toolsChanged || !saysToolsChanged(messages)) return;
    toolsChanged = true;
    deps.onToolsListChanged?.();
  };

  const checkStatus = (status: number) => {
    if (status === 401 || status === 403) {
      throw new McpError('auth', `The MCP server refused the credentials (${status}).`, {
        retryable: false,
        status,
      });
    }
    if (status >= 300 && status < 400) {
      throw new McpError(
        'http_status',
        `The MCP server answered with a redirect (${status}), which Weir does not follow.`,
        { retryable: false, status },
      );
    }
    if (status < 200 || status >= 300) {
      throw new McpError('http_status', `The MCP server answered ${status}.`, {
        retryable: status >= 500 || status === 408 || status === 429,
        status,
        maybeApplied: status >= 500,
      });
    }
  };

  const request = async (
    method: string,
    params: Record<string, unknown>,
    extra: Record<string, string> = {},
  ): Promise<unknown> => {
    const id = nextId++;
    const response = await send((base) => ({
      method: 'POST',
      url,
      headers: { ...base, ...extra },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal,
      done: (text) => responseFor(sseMessages(text), id) !== undefined,
    }));
    checkStatus(response.status);
    const session = response.headers['mcp-session-id'];
    if (session && !sessionId) sessionId = session;
    const streamed = /text\/event-stream/i.test(response.headers['content-type'] ?? '');
    let message: unknown;
    if (streamed) {
      const messages = sseMessages(response.body);
      noticeToolsChanged(messages);
      message = responseFor(messages, id);
    } else {
      try {
        const parsed: unknown = JSON.parse(response.body);
        if (Array.isArray(parsed)) noticeToolsChanged(parsed);
        message = Array.isArray(parsed) ? responseFor(parsed, id) : parsed;
      } catch {
        throw protocolError();
      }
    }
    const rpc = rpcResponseSchema.safeParse(message);
    if (!rpc.success || rpc.data.id !== id) throw protocolError();
    if (rpc.data.error) {
      const code = rpc.data.error.code;
      throw new McpError(
        'rpc_error',
        code === -32602
          ? 'The MCP server refused the arguments.'
          : code === -32601
            ? 'The MCP server does not support this request.'
            : `The MCP server answered with error ${code ?? 'unknown'}.`,
        // Only these two say that the request was refused before anything ran. An internal error
        // (-32603), or a timeout reported this way, can come after the tool made its change.
        { retryable: false, maybeApplied: code !== -32601 && code !== -32602 },
      );
    }
    return rpc.data.result;
  };

  const init = initializeResultSchema.safeParse(
    await request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'weir', title: 'Weir', version: '1.0.0' },
    }),
  );
  if (!init.success) throw protocolError();
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(init.data.protocolVersion)) {
    throw protocolError(
      `The MCP server speaks protocol version ${init.data.protocolVersion.slice(0, 20)}, which Weir does not support.`,
    );
  }
  protocolVersion = init.data.protocolVersion;
  const notified = await send((base) => ({
    method: 'POST',
    url,
    headers: base,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    signal,
  }));
  checkStatus(notified.status);

  return {
    server: {
      name: (init.data.serverInfo?.name ?? '').slice(0, 200),
      version: (init.data.serverInfo?.version ?? '').slice(0, 50),
      protocolVersion,
    },
    get sessionId() {
      return sessionId;
    },
    request,
    async close() {
      if (!sessionId) return;
      try {
        await deps.transport.send({ method: 'DELETE', url, headers: headers(), signal });
      } catch {
        // Best effort: the server expires idle sessions on its own.
      }
    },
  };
}

/** The server's identity and its tools (initialize + tools/list, following pages). */
export async function listMcpTools(
  server: McpServer,
  deps: McpClientDeps,
  signal: AbortSignal,
): Promise<{ server: McpServerInfo; tools: McpToolDefinition[]; skipped: number }> {
  const session = await openSession(server, deps, signal);
  try {
    const tools: McpToolDefinition[] = [];
    let skipped = 0;
    let cursor: string | undefined;
    for (let page = 0; page < MCP_LIMITS.maxListPages; page++) {
      const parsed = listResultSchema.safeParse(
        await session.request('tools/list', cursor ? { cursor } : {}),
      );
      if (!parsed.success) throw protocolError();
      for (const raw of parsed.data.tools) {
        const tool = toolSchema.safeParse(raw);
        if (!tool.success || tools.length >= MCP_LIMITS.maxTools) {
          skipped++;
          continue;
        }
        tools.push(tool.data);
      }
      cursor = parsed.data.nextCursor;
      if (!cursor) break;
    }
    return { server: session.server, tools, skipped };
  } finally {
    await session.close();
  }
}

/**
 * Calls one tool. The side-effect key goes out as `_meta["ai.weirlabs/idempotency-key"]` and as
 * the `Idempotency-Key` header, so a server that honours either applies a repeat once.
 */
export async function callMcpTool(
  server: McpServer,
  deps: McpClientDeps,
  call: {
    name: string;
    args: Record<string, unknown>;
    idempotencyKey: string;
    signal: AbortSignal;
  },
): Promise<McpCallResult> {
  const session = await openSession(server, deps, call.signal);
  try {
    const result = callResultSchema.safeParse(
      await session.request(
        'tools/call',
        {
          name: call.name,
          arguments: call.args,
          _meta: { [IDEMPOTENCY_META_KEY]: call.idempotencyKey },
        },
        { 'idempotency-key': call.idempotencyKey },
      ),
    );
    if (!result.success) throw protocolError();
    return {
      content: result.data.content ?? [],
      ...(result.data.structuredContent
        ? { structuredContent: result.data.structuredContent }
        : {}),
      isError: result.data.isError === true,
    };
  } finally {
    await session.close();
  }
}
