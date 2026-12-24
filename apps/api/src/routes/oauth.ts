// OAuth 2.1 for the workspace MCP server (SPEC FR-111, D-263, D-264): Weir is the authorisation
// server. The MCP authorization specification asks for:
//
// - protected resource metadata (RFC 9728) for each MCP URL, at
//   `/.well-known/oauth-protected-resource/v1/mcp/{ws}` (and `/mcp/{ws}`), naming this server;
// - authorisation server metadata (RFC 8414) at `/.well-known/oauth-authorization-server`, with
//   the console's consent screen as the authorization endpoint (`{console}/oauth/authorize`);
// - dynamic client registration (RFC 7591) at `POST /oauth/register`;
// - `POST /oauth/token` (authorization code with PKCE S256, refresh with rotation) and
//   `POST /oauth/revoke` (RFC 7009).
//
// These answer OAuth's own JSON (`{ error, error_description }`), not problem details, and carry
// `Cache-Control: no-store`. They are unauthenticated, so each is rate limited per client address
// in process (as the read limits, D-192). Secrets are never logged: tokens travel in the body,
// which is not logged, and client secrets in the Authorization header, which the logger redacts.
// Browser-based MCP clients may call them cross-origin (no cookies are involved).

import {
  MCP_OAUTH_SCOPE_STRING,
  type McpClientAuth,
  type McpOAuthForm,
  type McpOAuthResult,
  type McpTokenResponse,
  type RegisteredMcpClient,
} from '@weir/core';
import { RateLimited } from '@weir/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { BucketSpec, TokenBuckets } from '../plugins/read-rate-limit';

export interface OAuthRoutesDeps {
  registerMcpClient: (body: unknown) => Promise<McpOAuthResult<RegisteredMcpClient>>;
  exchangeMcpToken: (
    form: McpOAuthForm,
    auth: McpClientAuth,
  ) => Promise<McpOAuthResult<McpTokenResponse>>;
  revokeMcpToken: (form: McpOAuthForm, auth: McpClientAuth) => Promise<McpOAuthResult<null>>;
  /** Per-address buckets of these endpoints, on the server's clock. */
  oauthBuckets: TokenBuckets;
}

export interface OAuthRoutesOptions {
  /** The issuer: the api's public base URL, without a trailing slash (D-263). */
  issuer: string;
  /** The console's public origin; null turns OAuth off (the metadata answers 404). */
  consoleUrl: string | null;
}

/** Paths of the protected resource metadata, one per MCP path (RFC 9728 §3.1). */
const RESOURCE_METADATA_PATHS = [
  '/.well-known/oauth-protected-resource/v1/mcp/:workspaceId',
  '/.well-known/oauth-protected-resource/mcp/:workspaceId',
] as const;

/** The protected resource metadata URL for an MCP request, as its client reached the server. */
export function resourceMetadataUrl(request: FastifyRequest, workspaceId: string): string {
  const prefix = request.url.startsWith('/v1/') ? '/v1' : '';
  return `${request.protocol}://${request.host}/.well-known/oauth-protected-resource${prefix}/mcp/${encodeURIComponent(workspaceId)}`;
}

/** D-264 limits per client address. */
const OAUTH_RATE_LIMITS = {
  register: { limit: 30, windowSeconds: 3_600 },
  token: { limit: 120, windowSeconds: 60 },
  revoke: { limit: 60, windowSeconds: 60 },
} as const satisfies Record<string, BucketSpec>;

const TOO_MANY = (seconds: number) =>
  `Too many OAuth requests from this address. Wait ${seconds} ${seconds === 1 ? 'second' : 'seconds'} and try again.`;

const WORKSPACE_ID = /^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

const paramsSchema = z.object({ workspaceId: z.string().min(1).max(64) });

function limit(
  buckets: TokenBuckets,
  request: FastifyRequest,
  kind: keyof typeof OAUTH_RATE_LIMITS,
): void {
  const result = buckets.take(`oauth:${kind}:${request.ip}`, OAUTH_RATE_LIMITS[kind]);
  if (!result.granted) throw new RateLimited(TOO_MANY(result.retryAfter), [], result.retryAfter);
}

/** CORS for browser-based MCP clients: any origin, no credentials. */
function allowCrossOrigin(reply: FastifyReply): void {
  reply.header('access-control-allow-origin', '*');
  reply.header('access-control-allow-methods', 'GET, POST, OPTIONS');
  reply.header('access-control-allow-headers', 'authorization, content-type, mcp-protocol-version');
  reply.header('access-control-max-age', '600');
}

function sendResult<T>(reply: FastifyReply, result: McpOAuthResult<T>, okStatus = 200) {
  reply.header('cache-control', 'no-store');
  reply.header('pragma', 'no-cache');
  if (result.ok) {
    if (result.value === null) return reply.code(okStatus).send();
    return reply.code(okStatus).type('application/json').send(JSON.stringify(result.value));
  }
  const { error, description, status } = result.error;
  return reply
    .code(status)
    .type('application/json')
    .send(JSON.stringify({ error, error_description: description }));
}

const formError = (description: string): McpOAuthResult<never> => ({
  ok: false,
  error: { error: 'invalid_request', description, status: 400 },
});

/**
 * The request's parameters, one value each (RFC 6749 §3.2: a repeated parameter is an error), from
 * a form body or, leniently, a flat JSON object of strings.
 */
function formOf(body: unknown): McpOAuthForm | null {
  if (body instanceof URLSearchParams) {
    const form: Record<string, string> = {};
    for (const [name, value] of body) {
      if (name in form) return null;
      form[name] = value;
    }
    return form;
  }
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const form: Record<string, string> = {};
    for (const [name, value] of Object.entries(body)) {
      if (typeof value !== 'string') return null;
      form[name] = value;
    }
    return form;
  }
  return null;
}

/**
 * Client credentials (RFC 6749 §2.3.1): HTTP Basic (both parts form-encoded) or `client_id` and
 * `client_secret` in the form. Null when the two disagree or Basic is malformed.
 */
function clientAuthOf(request: FastifyRequest, form: McpOAuthForm): McpClientAuth | null {
  const header = request.headers.authorization;
  const basic = header ? /^Basic[ \t]+([A-Za-z0-9+/=]+)[ \t]*$/i.exec(header) : null;
  if (header && !basic) return null;
  if (basic?.[1]) {
    const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon < 0) return null;
    try {
      const id = decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' '));
      const secret = decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' '));
      if (form.client_secret !== undefined) return null;
      if (form.client_id !== undefined && form.client_id !== id) return null;
      return { clientId: id, clientSecret: secret };
    } catch {
      return null;
    }
  }
  return { clientId: form.client_id ?? null, clientSecret: form.client_secret ?? null };
}

export function oauthRoutes(
  deps: OAuthRoutesDeps,
  options: OAuthRoutesOptions,
): FastifyPluginAsyncZod {
  const issuer = options.issuer.replace(/\/+$/, '');
  const consoleUrl = options.consoleUrl?.replace(/\/+$/, '') ?? null;

  return async (app) => {
    // Token and revocation requests are forms (RFC 6749 §3.2). Encapsulated: only these routes.
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 16_384 },
      (_request, body, done) => done(null, new URLSearchParams(body as string)),
    );

    app.addHook('onRequest', async (_request, reply) => {
      allowCrossOrigin(reply);
    });

    app.get('/.well-known/oauth-authorization-server', async (_request, reply) => {
      if (!consoleUrl) return reply.callNotFound();
      reply.header('cache-control', 'public, max-age=3600');
      return {
        issuer,
        authorization_endpoint: `${consoleUrl}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        response_types_supported: ['code'],
        response_modes_supported: ['query'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: [
          'none',
          'client_secret_post',
          'client_secret_basic',
        ],
        revocation_endpoint_auth_methods_supported: [
          'none',
          'client_secret_post',
          'client_secret_basic',
        ],
        scopes_supported: MCP_OAUTH_SCOPE_STRING.split(' '),
      };
    });

    for (const url of RESOURCE_METADATA_PATHS) {
      app.get(url, { schema: { params: paramsSchema } }, async (request, reply) => {
        const { workspaceId } = request.params;
        if (!consoleUrl || !WORKSPACE_ID.test(workspaceId)) return reply.callNotFound();
        const prefix = url.includes('/v1/') ? '/v1' : '';
        reply.header('cache-control', 'public, max-age=3600');
        return {
          resource: `${request.protocol}://${request.host}${prefix}/mcp/${workspaceId}`,
          authorization_servers: [issuer],
          scopes_supported: MCP_OAUTH_SCOPE_STRING.split(' '),
          bearer_methods_supported: ['header'],
          resource_name: 'Weir workspace MCP server',
        };
      });
    }

    for (const url of ['/oauth/register', '/oauth/token', '/oauth/revoke']) {
      app.options(url, async (_request, reply) => reply.code(204).send());
    }

    app.post('/oauth/register', async (request, reply) => {
      limit(deps.oauthBuckets, request, 'register');
      if (!consoleUrl) return reply.callNotFound();
      return sendResult(reply, await deps.registerMcpClient(request.body), 201);
    });

    app.post('/oauth/token', async (request, reply) => {
      limit(deps.oauthBuckets, request, 'token');
      if (!consoleUrl) return reply.callNotFound();
      const form = formOf(request.body);
      if (!form) return sendResult(reply, formError('Send each parameter once, as a form.'));
      const auth = clientAuthOf(request, form);
      if (!auth) {
        reply.header('www-authenticate', 'Basic realm="weir"');
        return sendResult(reply, {
          ok: false,
          error: {
            error: 'invalid_client',
            description: 'The client could not be authenticated.',
            status: 401,
          },
        });
      }
      const result = await deps.exchangeMcpToken(form, auth);
      if (!result.ok && result.error.status === 401 && request.headers.authorization) {
        reply.header('www-authenticate', 'Basic realm="weir"');
      }
      return sendResult(reply, result);
    });

    app.post('/oauth/revoke', async (request, reply) => {
      limit(deps.oauthBuckets, request, 'revoke');
      if (!consoleUrl) return reply.callNotFound();
      const form = formOf(request.body);
      if (!form) return sendResult(reply, formError('Send each parameter once, as a form.'));
      const auth = clientAuthOf(request, form);
      if (!auth) {
        return sendResult(reply, {
          ok: false,
          error: {
            error: 'invalid_client',
            description: 'The client could not be authenticated.',
            status: 401,
          },
        });
      }
      return sendResult(reply, await deps.revokeMcpToken(form, auth));
    });
  };
}
