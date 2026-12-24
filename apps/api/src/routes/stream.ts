// GET /v1/stream (SPEC §8, FR-26, NFR-03, BUILD_PLAN §3.5, D-90): Server-Sent Events of a
// workspace's ledger entries, as IDs, for a console session or an API key with any read scope.
//
//   curl -N -H "Authorization: Bearer $KEY" "https://api.<domain>/v1/stream?topics=events,runs"
//
// Authentication: `Authorization: Bearer <key>` (the key's workspace; `ws` may repeat it), else
// the console's session cookie with `ws=<workspace ID>`. Cookie requests must come from the
// console's own origin. Topics the caller may not read are left out (`ready` lists the granted
// ones); none left is 403. Resume with the `Last-Event-ID` header (or `lastEventId`, for clients
// that cannot set headers). Open streams re-check their access every minute and end when the
// session or key expires, is revoked, or loses access.

import type { ApiCaller, LivePrincipal, WorkspaceAccess } from '@weir/core';
import { permittedLiveTopics } from '@weir/core';
import {
  Forbidden,
  LIVE_TOPICS,
  type LiveTopic,
  liveTopicsParamSchema,
  NotFound,
  PROBLEM_CONTENT_TYPE,
  parseLiveCursor,
  problemDetailsSchema,
  problemType,
  Unauthorized,
} from '@weir/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { type ApiKeyAuthDeps, authenticateBearer } from '../plugins/api-key-auth';
import type { LiveHub, StreamSink, Subscription } from '../sse/hub';
import type { SessionLookup } from '../sse/session';

export interface StreamLimits {
  /** Open streams per user or key on this process. */
  perPrincipal: number;
  /** Open streams on this process. */
  total: number;
  /** How often an open stream re-checks its session or key and membership. */
  revalidateMs: number;
  /** Bytes buffered for a slow client before it is dropped. */
  maxBufferedBytes: number;
}

export const DEFAULT_STREAM_LIMITS: StreamLimits = {
  perPrincipal: 25,
  total: 10_000,
  revalidateMs: 60_000,
  maxBufferedBytes: 1_048_576,
};

export interface StreamRoutesDeps extends ApiKeyAuthDeps {
  hub: LiveHub;
  session: SessionLookup;
  /** core resolveLiveWorkspace. */
  resolveWorkspace: (
    user: { id: string; name: string },
    workspaceId: string,
  ) => Promise<WorkspaceAccess | null>;
  /** core isApiKeyUsable. */
  isKeyUsable: (key: ApiCaller) => Promise<boolean>;
  /** The console origin cookie requests must come from (BETTER_AUTH_URL), or null. */
  consoleOrigin: string | null;
  now: () => Date;
  limits: StreamLimits;
}

const DETAILS = {
  workspaceRequired: 'Name the workspace to follow with the ws parameter.',
  workspaceNotFound: 'Workspace not found.',
  signIn: 'Your session has ended. Sign in again to follow live updates.',
  crossSite: 'Live updates can only be opened from the Weir console.',
  keyScopes: 'This API key cannot read live updates. Give it the runs:read or ledger:read scope.',
  role: 'Your role does not allow live updates for this workspace.',
  tooMany: 'Too many live streams are open. Close some tabs or connections and try again.',
  unavailable: 'Live updates are not available right now. Try again in a moment.',
} as const;

const querySchema = z.object({
  topics: liveTopicsParamSchema
    .optional()
    .describe(
      'Comma-separated topics: events, runs, approvals, knowledge, ledger (and notifications and replies for a signed-in member). Defaults to every topic the caller may read',
    ),
  ws: z
    .string()
    .max(64)
    .optional()
    .describe('The workspace ID (ws_…). API keys are bound to one workspace and may omit it'),
  lastEventId: z
    .string()
    .max(32)
    .optional()
    .describe(
      'Resume after this stream event ID, for clients that cannot send the Last-Event-ID header',
    ),
});

const streamSchema = {
  operationId: 'streamLiveUpdates',
  summary: 'Follow live updates',
  description:
    'Server-Sent Events of the workspace’s ledger entries, as IDs, on the chosen topics (events, runs, approvals, knowledge, ledger, and for a signed-in member their notifications). Resume with Last-Event-ID; a heartbeat comment arrives every 15 seconds.',
  tags: ['Live updates'],
  security: [{ bearerAuth: [] }],
  querystring: querySchema,
  response: {
    401: problemDetailsSchema.describe('No valid API key or session'),
    403: problemDetailsSchema.describe('No read access to live updates'),
    404: problemDetailsSchema.describe('Workspace not found'),
    429: problemDetailsSchema.describe('Too many open streams'),
    503: problemDetailsSchema.describe('Shutting down or at capacity; retry later'),
  },
} as const;

interface Authorised {
  orgId: string;
  workspaceId: string;
  topics: LiveTopic[];
  principalKey: string;
  /** The signed-in member of a console stream (their own notifications, D-133); null for keys. */
  userId: string | null;
  /** When the credential stops being valid (session or key expiry), if ever. */
  expiresAt: Date | null;
  /** Re-checks the credential and access; false ends the stream. */
  stillAllowed: () => Promise<boolean>;
}

function sameOrigin(request: FastifyRequest, consoleOrigin: string | null): boolean {
  const site = request.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  return consoleOrigin !== null && origin === consoleOrigin;
}

async function authoriseKey(
  deps: StreamRoutesDeps,
  request: FastifyRequest,
  reply: FastifyReply,
  requested: readonly LiveTopic[],
  ws: string | undefined,
): Promise<Authorised> {
  const key = await authenticateBearer(deps, request, reply);
  if (ws !== undefined && ws !== key.workspaceId) throw new NotFound(DETAILS.workspaceNotFound);
  const principal: LivePrincipal = { kind: 'api_key', scopes: key.scopes };
  const topics = permittedLiveTopics(principal, requested);
  if (topics.length === 0) throw new Forbidden(DETAILS.keyScopes);
  return {
    orgId: key.orgId,
    workspaceId: key.workspaceId,
    topics,
    principalKey: key.id,
    userId: null,
    expiresAt: key.expiresAt === null ? null : new Date(key.expiresAt),
    stillAllowed: () => deps.isKeyUsable(key),
  };
}

async function authoriseSession(
  deps: StreamRoutesDeps,
  request: FastifyRequest,
  requested: readonly LiveTopic[],
  ws: string | undefined,
): Promise<Authorised> {
  const cookie = request.headers.cookie ?? '';
  if (!sameOrigin(request, deps.consoleOrigin)) throw new Forbidden(DETAILS.crossSite);
  const session = await deps.session(cookie);
  if (!session) throw new Unauthorized(DETAILS.signIn);
  if (ws === undefined) throw request.server.httpErrors.badRequest(DETAILS.workspaceRequired);
  const access = await deps.resolveWorkspace(session.user, ws);
  if (!access) throw new NotFound(DETAILS.workspaceNotFound);
  const topics = permittedLiveTopics({ kind: 'session', role: access.member.role }, requested);
  if (topics.length === 0) throw new Forbidden(DETAILS.role);
  return {
    orgId: access.org.id,
    workspaceId: access.workspace.id,
    topics,
    principalKey: session.user.id,
    userId: session.user.id,
    expiresAt: session.expiresAt,
    stillAllowed: async () => {
      const current = await deps.session(cookie);
      if (!current || current.user.id !== session.user.id) return false;
      const again = await deps.resolveWorkspace(current.user, ws);
      if (!again || again.org.id !== access.org.id) return false;
      // A role change that removes a topic ends the stream; the client reconnects with fewer.
      const now = permittedLiveTopics({ kind: 'session', role: again.member.role }, topics);
      return now.length === topics.length;
    },
  };
}

/** Longest delay setTimeout accepts (about 24.8 days). */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export function streamRoutes(deps: StreamRoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    app.get('/v1/stream', { schema: streamSchema }, async (request, reply) => {
      const { topics: topicsParam, ws, lastEventId: lastEventIdParam } = request.query;
      const requested = topicsParam ?? [...LIVE_TOPICS];
      const hasBearer = request.headers.authorization !== undefined;
      if (!hasBearer && request.headers.cookie === undefined) {
        // No credentials at all: the API key challenge (D-86).
        await authenticateBearer(deps, request, reply);
      }
      const authorised = hasBearer
        ? await authoriseKey(deps, request, reply, requested, ws)
        : await authoriseSession(deps, request, requested, ws);
      if (request.apiKey) {
        // Long-lived: record the use when the stream opens, not only when it ends (D-86).
        deps.recordUse(request.apiKey).catch((error: unknown) => {
          request.log.warn({ err: error }, 'recording API key use failed');
        });
      }

      const { hub, limits } = deps;
      if (hub.closed || hub.size >= limits.total) {
        // Sent directly: the error handler turns every 5xx into a generic 500 (D-60).
        return reply
          .code(503)
          .header('retry-after', '5')
          .type(PROBLEM_CONTENT_TYPE)
          .send({
            type: problemType('service_unavailable'),
            title: 'Service unavailable',
            status: 503,
            detail: DETAILS.unavailable,
            code: 'service_unavailable',
          });
      }
      if (hub.countFor(authorised.principalKey) >= limits.perPrincipal) {
        reply.header('retry-after', '30');
        throw app.httpErrors.tooManyRequests(DETAILS.tooMany);
      }

      const lastEventId = parseLiveCursor(
        (request.headers['last-event-id'] as string | undefined) ?? lastEventIdParam,
      );

      // From here on the response is written by hand; Fastify still runs onResponse at the end.
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        // no-transform stops compressing proxies (and Next.js in development) from buffering.
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
        ...(request.raw.httpVersionMajor < 2 ? { connection: 'keep-alive' } : {}),
      });
      raw.flushHeaders();

      const sink: StreamSink = {
        write: (chunk) => {
          if (raw.destroyed || raw.writableEnded) return false;
          raw.write(chunk);
          return raw.writableLength <= limits.maxBufferedBytes;
        },
        close: () => {
          if (!raw.writableEnded) raw.end();
        },
      };

      let subscription: Subscription | null = null;
      let ended = false;
      let expiryTimer: NodeJS.Timeout | null = null;
      let recheckTimer: NodeJS.Timeout | null = null;
      const end = () => {
        if (ended) return;
        ended = true;
        if (expiryTimer) clearTimeout(expiryTimer);
        if (recheckTimer) clearTimeout(recheckTimer);
        subscription?.close();
        sink.close();
      };
      request.raw.on('close', end);
      raw.on('close', end);

      try {
        subscription = await hub.open({
          orgId: authorised.orgId,
          workspaceId: authorised.workspaceId,
          topics: authorised.topics,
          lastEventId,
          principalKey: authorised.principalKey,
          userId: authorised.userId,
          sink,
        });
      } catch (error) {
        // A client that left during the opening reads is routine; anything else is worth a look.
        if (ended) request.log.debug({ err: error }, 'live stream closed while opening');
        else request.log.warn({ err: error }, 'live stream could not open');
        end();
        return;
      }
      if (ended) {
        subscription.close();
        return;
      }

      if (authorised.expiresAt) {
        const ms = authorised.expiresAt.getTime() - deps.now().getTime();
        expiryTimer = setTimeout(end, Math.max(0, Math.min(ms, MAX_TIMEOUT_MS)));
        expiryTimer.unref();
      }
      const recheck = () => {
        // Jitter spreads re-checks of streams opened together.
        const delay = limits.revalidateMs * (0.8 + Math.random() * 0.4);
        recheckTimer = setTimeout(async () => {
          if (ended) return;
          try {
            if (!(await authorised.stillAllowed())) {
              request.log.info({ code: 'live_access_ended' }, 'live stream access ended');
              end();
              return;
            }
          } catch (error) {
            // Keep the stream on a transient failure; the next re-check decides.
            request.log.warn({ err: error }, 'live stream re-check failed');
          }
          recheck();
        }, delay);
        recheckTimer.unref();
      };
      recheck();
    });
  };
}
