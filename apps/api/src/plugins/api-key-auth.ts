// API key authentication for /v1 routes (SPEC §8, SEC-04, D-86). A route opts in by naming the
// scope it needs in its config:
//
//   app.post('/v1/events', { config: { apiKeyScope: 'events:write' }, schema }, handler)
//
// The check runs in onRequest, before the body is read, so unauthenticated callers cannot make
// the server parse or validate anything. Failures are thrown as WeirErrors and rendered as
// problem details by the error handler: 401 `unauthorized` with a `WWW-Authenticate` challenge
// (RFC 6750) or 403 `forbidden` for a missing scope. The secret is never logged: the logger
// redacts the authorization header, and nothing here writes it anywhere.

import type { ApiCaller, ApiKeyFailure } from '@weir/core';
import { type ApiKeyScope, CLI_OAUTH_COPY, Forbidden, Unauthorized } from '@weir/schemas';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * The API key scope this route needs, or a list of which any one is enough (D-90: approvals
     * read with `runs:read` or `approvals:write`). Routes without it are not key-authenticated.
     */
    apiKeyScope?: ApiKeyScope | readonly [ApiKeyScope, ...ApiKeyScope[]] | 'any';
  }
  interface FastifyRequest {
    /**
     * The API key or Weir CLI session (D-345) that authenticated this request, on routes with
     * `config.apiKeyScope`.
     */
    apiKey: ApiCaller | null;
  }
}

/** Why a bearer credential was refused; `mcp_token` is an MCP client's token on API v1. */
type BearerFailure = ApiKeyFailure | 'mcp_token';

/** What the plugin needs from @weir/core; contract tests pass fakes. */
export interface ApiKeyAuthDeps {
  /** An API key (`cdt_`) or a Weir CLI access token (`wat_`, D-345). */
  authenticate: (
    secret: string,
  ) => Promise<{ ok: true; key: ApiCaller } | { ok: false; reason: BearerFailure }>;
  /** Records the use after the response (D-86). Errors are logged, never sent. */
  recordUse: (key: ApiCaller) => Promise<unknown>;
}

const REALM = 'Bearer realm="weir"';

/** D-86 copy. Revoked and expired are only reported once the secret matched. */
const API_KEY_DETAILS = {
  missing: 'Send an API key in the Authorization header as Bearer followed by the key.',
  invalid: 'The API key is not valid. Check that you copied the whole key.',
  revoked: 'This API key has been revoked. Create a new key in Developers > API keys.',
  expired: 'This API key has expired. Create a new key in Developers > API keys.',
} as const satisfies Record<ApiKeyFailure | 'missing', string>;

/** D-345 copy for Weir CLI access tokens. */
const CLI_TOKEN_DETAILS = {
  invalid: 'The access token is not valid. Run weir login again.',
  revoked: 'This CLI session was signed out. Run weir login again.',
  expired: 'The access token has expired. Refresh it, or run weir login again.',
  mcp_token: CLI_OAUTH_COPY.mcpTokenOnV1,
} as const satisfies Record<BearerFailure, string>;

/** One scope: D-86 copy. Several accepted scopes: names them all, since any one will do. */
const missingScopeDetail = (accepted: readonly ApiKeyScope[], cli: boolean): string => {
  const who = cli ? 'This CLI session' : 'This API key';
  const tail = cli ? ' Your role may not allow it, or it was not allowed at sign-in.' : '';
  return accepted.length === 1
    ? `${who} does not have the ${accepted[0]} scope.${tail}`
    : `${who} needs the ${accepted.slice(0, -1).join(', ')} or ${accepted.at(-1)} scope.${tail}`;
};

/** `Bearer <token>`, scheme case-insensitive (RFC 9110 §11.1), exactly one token. */
const BEARER = /^Bearer[ \t]+([^\s]+)[ \t]*$/i;
/** Any other scheme (`Basic …`, a bare key) means no bearer key was sent, not a wrong one. */
const BEARER_SCHEME = /^Bearer(?:[ \t]|$)/i;

function refuse(
  reply: FastifyReply,
  reason: keyof typeof API_KEY_DETAILS | BearerFailure,
  oauth = false,
): never {
  reply.header(
    'www-authenticate',
    reason === 'missing' ? REALM : `${REALM}, error="invalid_token"`,
  );
  if (reason === 'missing') throw new Unauthorized(API_KEY_DETAILS.missing);
  throw new Unauthorized(
    oauth || reason === 'mcp_token' ? CLI_TOKEN_DETAILS[reason] : API_KEY_DETAILS[reason],
  );
}

/**
 * Authenticates the request's bearer API key and sets `request.apiKey`, or throws 401 with the
 * D-86 copy and challenge. Checks no scope: routes with their own rules (the live stream's "any
 * read", D-90) call this directly.
 */
export async function authenticateBearer(
  deps: ApiKeyAuthDeps,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<ApiCaller> {
  const header = request.headers.authorization;
  if (header === undefined || !BEARER_SCHEME.test(header.trim())) refuse(reply, 'missing');
  const match = BEARER.exec(header);
  const secret = match?.[1];
  if (!secret) refuse(reply, 'invalid');

  const result = await deps.authenticate(secret);
  if (!result.ok) refuse(reply, result.reason, secret.startsWith('wat_'));
  request.apiKey = result.key;
  return result.key;
}

async function authenticate(
  deps: ApiKeyAuthDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  scope: ApiKeyScope | readonly [ApiKeyScope, ...ApiKeyScope[]] | 'any',
): Promise<void> {
  const key = await authenticateBearer(deps, request, reply);
  // `any`: every valid credential may call the route (`GET /v1/me`, D-345).
  if (scope === 'any') return;
  const accepted: readonly ApiKeyScope[] = typeof scope === 'string' ? [scope] : scope;
  if (!accepted.some((candidate) => key.scopes.includes(candidate))) {
    throw new Forbidden(missingScopeDetail(accepted, key.kind === 'cli'));
  }
}

export function registerApiKeyAuth(app: FastifyInstance, deps: ApiKeyAuthDeps): void {
  app.decorateRequest('apiKey', null);

  app.addHook('onRequest', async (request, reply) => {
    const scope = request.routeOptions.config.apiKeyScope;
    if (scope === undefined) return;
    await authenticate(deps, request, reply, scope);
  });

  app.addHook('onResponse', async (request) => {
    const key = request.apiKey;
    if (!key) return;
    try {
      await deps.recordUse(key);
    } catch (error) {
      request.log.warn({ err: error, keyId: key.id }, 'recording API key use failed');
    }
  });
}
