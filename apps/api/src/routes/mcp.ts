// The workspace MCP server (SPEC FR-111, FR-33, D-13, D-41, D-78, D-164, D-263): Streamable HTTP
// with the official @modelcontextprotocol/sdk at `/v1/mcp/{workspaceId}` (D-13's canonical path)
// and `/mcp/{workspaceId}` (SPEC §8). Two ways to authenticate, both a bearer token checked before
// the body is read; the path must name the token's own workspace:
//
// - an API key with `contracts:call` (D-164, unchanged): tools are the contracts the key may call;
// - an OAuth access token Weir issued (`wat_…`, D-263 to D-265): the client acts as the person
//   who authorised it, in that workspace only, and sees every active contract.
//
// Without a credential the 401 challenge names the protected resource metadata (RFC 9728), so an
// MCP client can discover the authorisation server and start OAuth with only the server URL.
//
// The server is stateless: every POST builds a fresh MCP server bound to the caller, answers with
// JSON (no session, no server-initiated stream), and is closed afterwards, so any api replica can
// answer any request. GET and DELETE (stream and session management) are 405 as the transport
// spec allows. `tools/call` publishes the contract event through gateway.publish() with source
// `mcp` and returns the accepted event and its runs, or the gateway's reason with `isError` when
// a check blocked it. Arguments and results are never logged (golden rule 8).

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import {
  type AuthenticatedMcpGrant,
  apiKeyRequestContext,
  findMcpTool,
  type McpAccessTokenResult,
  type McpToolEntry,
  mcpOAuthRequestContext,
} from '@weir/core';
import type { Principal, PublishInput, PublishResult } from '@weir/gateway';
import { Forbidden, MCP_OAUTH_COPY, MCP_OAUTH_TAGS, Unauthorized } from '@weir/schemas';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { type ApiKeyAuthDeps, authenticateBearer } from '../plugins/api-key-auth';
import type { EventRoutesDeps } from './events';
import { setRateLimitHeaders } from './events';
import { resourceMetadataUrl } from './oauth';

export interface McpRoutesDeps extends ApiKeyAuthDeps {
  /** The tools the key may call (core listMcpToolsForKey). */
  listMcpTools: (key: NonNullable<FastifyRequest['apiKey']>) => Promise<McpToolEntry[]>;
  /** The tools an OAuth-authorised client may call (core listMcpToolsForGrant, D-265). */
  listMcpToolsForGrant: (grant: AuthenticatedMcpGrant) => Promise<McpToolEntry[]>;
  /** Authenticates a Weir-issued OAuth access token (core authenticateMcpAccessToken). */
  authenticateMcpToken: (token: string) => Promise<McpAccessTokenResult>;
  /** Records the grant's use after the response, at most once a minute. */
  recordMcpGrantUse: (grant: AuthenticatedMcpGrant) => Promise<unknown>;
  publish: EventRoutesDeps['publish'];
  /** Build version for serverInfo (WEIR_VERSION). */
  serverVersion: string;
  /** Whether Weir's OAuth is on (the console URL is known): adds `resource_metadata` (D-263). */
  oauth: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** The OAuth grant that authenticated this MCP request (D-265), else null. */
    mcpGrant: AuthenticatedMcpGrant | null;
  }
}

/** Paths the server answers on (D-13 canonical first, then the SPEC §8 short form). */
const MCP_PATHS = ['/v1/mcp/:workspaceId', '/mcp/:workspaceId'] as const;

/** What clients see on initialize (D-193): how calls behave, since tools return no results. */
const MCP_INSTRUCTIONS =
  'Each tool is a Weir contract of this workspace. Calling a tool publishes an event through the gateway checks and returns at once with the status, the event ID, the correlation ID and the runs it started; it does not return the outcome of those runs. A blocked call returns isError with the reason and the checks. Read run outcomes with the HTTP API (GET /v1/runs/{id}).';

/** D-164 copy. */
const MCP_COPY = {
  otherWorkspace:
    'This API key belongs to another workspace. Use the MCP URL shown in that workspace.',
  missingScope: 'This API key does not have the contracts:call scope.',
  methodNotAllowed: 'This MCP server is stateless. Send JSON-RPC messages with POST.',
  unknownTool: (name: string) =>
    `No tool named ${name}. Call tools/list to see the tools this key can call.`,
  failed: 'The call could not be completed. Try again.',
  blocked: (reason: string) => `The gateway blocked this call: ${reason}`,
} as const;

const paramsSchema = z.object({ workspaceId: z.string().min(1).max(64) });

/** What a `tools/call` returns to the client (structured, plus the same JSON as text). */
function toolCallResult(result: PublishResult): CallToolResult {
  const structured = result.accepted
    ? {
        status: 'accepted' as const,
        eventId: result.event.id,
        correlationId: result.event.correlationId,
        runs: result.routed.runIds.map((id) => ({ id })),
      }
    : {
        status: 'blocked' as const,
        eventId: result.event.id,
        reason: result.event.reason ?? 'The gateway blocked the event.',
        checks: result.checks,
      };
  const text = result.accepted
    ? JSON.stringify(structured)
    : `${MCP_COPY.blocked(structured.reason as string)}\n${JSON.stringify(structured)}`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
    ...(result.accepted ? {} : { isError: true }),
  };
}

/** Who is calling: an API key or an OAuth grant, with what it may call and how it publishes. */
interface McpCaller {
  workspaceId: PublishInput['workspaceId'];
  /** For logs: the key or grant ID, never a secret. */
  logFields: Record<string, string>;
  listTools: () => Promise<McpToolEntry[]>;
  context: () => {
    tenant: Parameters<EventRoutesDeps['publish']>[0];
    source: PublishInput['source'];
    principal: Principal;
  };
}

function keyCaller(deps: McpRoutesDeps, key: NonNullable<FastifyRequest['apiKey']>): McpCaller {
  return {
    workspaceId: key.workspaceId,
    logFields: { keyId: key.id },
    listTools: () => deps.listMcpTools(key),
    context: () => apiKeyRequestContext(key, 'mcp'),
  };
}

function grantCaller(deps: McpRoutesDeps, grant: AuthenticatedMcpGrant): McpCaller {
  return {
    workspaceId: grant.workspaceId,
    logFields: { grantId: grant.grantId },
    listTools: () => deps.listMcpToolsForGrant(grant),
    context: () => mcpOAuthRequestContext(grant),
  };
}

function mcpServer(
  deps: McpRoutesDeps,
  caller: McpCaller,
  reply: FastifyReply,
  log: FastifyBaseLogger,
): Server {
  const server = new Server(
    { name: 'weir', title: 'Weir', version: deps.serverVersion },
    { capabilities: { tools: { listChanged: false } }, instructions: MCP_INSTRUCTIONS },
  );
  // Loaded once per request: list and call see the same tools.
  let tools: Promise<McpToolEntry[]> | null = null;
  const loadTools = () => {
    tools ??= caller.listTools();
    return tools;
  };
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof McpError) throw error;
      log.error({ err: error, ...caller.logFields }, 'MCP request failed');
      throw new McpError(ErrorCode.InternalError, MCP_COPY.failed);
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, () =>
    guarded(async () => ({ tools: (await loadTools()).map((entry) => entry.tool) })),
  );

  server.setRequestHandler(CallToolRequestSchema, (request) =>
    guarded(async () => {
      const entry = findMcpTool(await loadTools(), request.params.name);
      if (!entry)
        throw new McpError(ErrorCode.InvalidParams, MCP_COPY.unknownTool(request.params.name));
      const { tenant, principal, source } = caller.context();
      const result = await deps.publish(tenant, {
        workspaceId: caller.workspaceId,
        name: entry.contractName,
        data: request.params.arguments ?? {},
        source,
        principal,
      });
      setRateLimitHeaders(reply, result);
      return toolCallResult(result);
    }),
  );
  return server;
}

const REALM = 'Bearer realm="weir"';
const BEARER = /^Bearer[ \t]+([^\s]+)[ \t]*$/i;
const BEARER_SCHEME = /^Bearer(?:[ \t]|$)/i;

/** The challenge of a 401: with `resource_metadata` (RFC 9728 §5.1) when OAuth is on. */
function challenge(
  deps: McpRoutesDeps,
  request: FastifyRequest,
  workspaceId: string,
  error: 'invalid_token' | null,
): string {
  const parts = [REALM];
  if (error) parts.push(`error="${error}"`);
  if (deps.oauth) parts.push(`resource_metadata="${resourceMetadataUrl(request, workspaceId)}"`);
  return parts.join(', ');
}

const OAUTH_FAILURE_COPY = {
  invalid: MCP_OAUTH_COPY.invalidToken,
  expired: MCP_OAUTH_COPY.expiredToken,
  revoked: MCP_OAUTH_COPY.revokedToken,
} as const;

/**
 * Authenticates an MCP request before its body is read: an OAuth access token (by its `wat_`
 * tag) or else an API key with `contracts:call`, in the workspace the path names.
 */
async function authenticateMcp(
  deps: McpRoutesDeps,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  // onRequest runs before params validation: the router has matched them, nothing more.
  const workspaceId = (request.params as { workspaceId?: string }).workspaceId ?? '';
  const header = request.headers.authorization;
  if (header === undefined || !BEARER_SCHEME.test(header.trim())) {
    reply.header('www-authenticate', challenge(deps, request, workspaceId, null));
    throw new Unauthorized(deps.oauth ? MCP_OAUTH_COPY.missingCredential : API_KEY_MISSING);
  }
  const token = BEARER.exec(header)?.[1];
  if (token?.startsWith(MCP_OAUTH_TAGS.access)) {
    const result = await deps.authenticateMcpToken(token);
    if (!result.ok) {
      reply.header('www-authenticate', challenge(deps, request, workspaceId, 'invalid_token'));
      throw new Unauthorized(OAUTH_FAILURE_COPY[result.reason]);
    }
    // A token is for one workspace (its audience, RFC 8707): elsewhere it is not valid.
    if (workspaceId !== result.grant.workspaceId) {
      reply.header('www-authenticate', challenge(deps, request, workspaceId, 'invalid_token'));
      throw new Unauthorized(MCP_OAUTH_COPY.otherWorkspace);
    }
    request.mcpGrant = result.grant;
    return;
  }

  // API keys (D-164): unchanged behaviour and copy.
  const key = await authenticateBearer(deps, request, reply);
  if (!key.scopes.includes('contracts:call')) throw new Forbidden(MCP_COPY.missingScope);
  if (workspaceId !== key.workspaceId) throw new Forbidden(MCP_COPY.otherWorkspace);
}

const API_KEY_MISSING =
  'Send an API key in the Authorization header as Bearer followed by the key.';

/** Fastify request to a Fetch API request for the SDK's web-standard transport. */
function toWebRequest(request: FastifyRequest): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return new Request(`${request.protocol}://${request.host}${request.url}`, {
    method: request.method,
    headers,
  });
}

export function mcpRoutes(deps: McpRoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    app.decorateRequest('mcpGrant', null);
    app.addHook('onResponse', async (request) => {
      const grant = request.mcpGrant;
      if (!grant) return;
      try {
        await deps.recordMcpGrantUse(grant);
      } catch (error) {
        request.log.warn({ err: error, grantId: grant.grantId }, 'recording MCP grant use failed');
      }
    });

    for (const url of MCP_PATHS) {
      app.route({
        method: ['GET', 'POST', 'DELETE'],
        url,
        schema: { params: paramsSchema },
        onRequest: async (request, reply) => {
          await authenticateMcp(deps, request, reply);
        },
        handler: async (request, reply) => {
          const caller = request.mcpGrant
            ? grantCaller(deps, request.mcpGrant)
            : request.apiKey
              ? keyCaller(deps, request.apiKey)
              : null;
          if (!caller) throw new Error('MCP authentication did not run.');
          if (request.method !== 'POST') {
            reply.header('allow', 'POST');
            throw app.httpErrors.methodNotAllowed(MCP_COPY.methodNotAllowed);
          }

          const server = mcpServer(deps, caller, reply, request.log);
          // No sessionIdGenerator: stateless mode.
          const transport = new WebStandardStreamableHTTPServerTransport({
            enableJsonResponse: true,
          });
          try {
            await server.connect(transport);
            const response = await transport.handleRequest(toWebRequest(request), {
              parsedBody: request.body,
            });
            const body = await response.text();
            reply.code(response.status);
            response.headers.forEach((value, name) => {
              reply.header(name, value);
            });
            return reply.send(body.length > 0 ? body : undefined);
          } finally {
            await server.close();
          }
        },
      });
    }
  };
}
