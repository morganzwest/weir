// SCIM 2.0 (RFC 7643, RFC 7644, SPEC §8 `ALL /scim/v2/*`, FR-13, ADR 0003, T7.4): Users, Groups
// and the discovery documents for the organisation named by the bearer token. Requests and
// responses use `application/scim+json` and errors use the SCIM error schema, not problem
// details, so this plugin has its own content type parser and error handler.
//
// The token is checked in onRequest, before the body is read; it is never logged. Each token has
// a fixed-window request budget in this process (D-166). Discovery documents are public.

import {
  createScimGroup,
  createScimUser,
  deleteScimGroup,
  deleteScimUser,
  getScimGroup,
  getScimUser,
  listScimGroups,
  listScimUsers,
  patchScimGroup,
  patchScimUser,
  replaceScimGroup,
  replaceScimUser,
  SCIM_SCHEMAS,
  ScimError,
  type ScimListQuery,
  type ScimPrincipal,
  scimResourceTypes,
  scimSchemas,
  scimServiceProviderConfig,
} from '@weir/core';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    /** The SCIM token that authenticated this request, under /scim/v2. */
    scimPrincipal: ScimPrincipal | null;
  }
}

export interface ScimRoutesDeps {
  /** Core authenticateScimToken with the clock bound; null for any failure. */
  authenticateScim: (secret: string) => Promise<ScimPrincipal | null>;
  /** Records the use after the response (at most once a minute). Errors are logged. */
  recordScimUse: (principal: ScimPrincipal) => Promise<void>;
}

export interface ScimRouteOptions extends ScimRoutesDeps {
  /** Public api origin; the SCIM base URL is `{publicUrl}/scim/v2`. */
  publicUrl: string;
  now: () => Date;
  /** Requests per token per minute (default 1,500, about 25 a second). */
  requestsPerMinute?: number;
}

const SCIM_CONTENT_TYPE = 'application/scim+json; charset=utf-8';
const BEARER = /^Bearer[ \t]+([^\s]+)[ \t]*$/i;
const PREFIX = '/scim/v2';

/** A fixed one-minute window per token. Small: one entry per active token. */
export class ScimRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  constructor(private readonly limit: number) {}

  /** Seconds to wait, or 0 when the request may proceed. */
  take(key: string, now: number): number {
    const window = this.windows.get(key);
    if (!window || now - window.start >= 60_000) {
      this.windows.set(key, { start: now, count: 1 });
      if (this.windows.size > 10_000) this.prune(now);
      return 0;
    }
    if (window.count >= this.limit)
      return Math.max(1, Math.ceil((window.start + 60_000 - now) / 1000));
    window.count += 1;
    return 0;
  }

  private prune(now: number) {
    for (const [key, window] of this.windows) {
      if (now - window.start >= 60_000) this.windows.delete(key);
    }
  }
}

function send(reply: FastifyReply, status: number, body: unknown) {
  return reply.code(status).header('content-type', SCIM_CONTENT_TYPE).send(JSON.stringify(body));
}

function sendError(reply: FastifyReply, error: ScimError) {
  return send(reply, error.status, error.toJSON());
}

const principalOf = (request: FastifyRequest): ScimPrincipal => {
  const principal = request.scimPrincipal;
  if (!principal) throw new ScimError(401, 'Authentication is required.');
  return principal;
};

const query = (request: FastifyRequest): ScimListQuery => {
  const raw = request.query as Record<string, unknown>;
  const pick = (name: string) =>
    typeof raw[name] === 'string' ? (raw[name] as string) : undefined;
  const result: ScimListQuery = {};
  for (const key of ['filter', 'startIndex', 'count', 'excludedAttributes'] as const) {
    const value = pick(key);
    if (value !== undefined) result[key] = value;
  }
  return result;
};

const idOf = (request: FastifyRequest) => (request.params as { id: string }).id;

export function scimRoutes(options: ScimRouteOptions) {
  const base = `${options.publicUrl.replace(/\/+$/, '')}${PREFIX}`;
  const limiter = new ScimRateLimiter(options.requestsPerMinute ?? 1500);

  return async function scim(app: FastifyInstance): Promise<void> {
    app.decorateRequest('scimPrincipal', null);

    // SCIM clients send application/scim+json (RFC 7644 §3.1); some send application/json.
    app.addContentTypeParser(
      ['application/scim+json'],
      { parseAs: 'string', bodyLimit: 1_048_576 },
      (_request, body, done) => {
        try {
          done(null, body === '' ? undefined : JSON.parse(body as string));
        } catch {
          done(new ScimError(400, 'The body is not valid JSON.', 'invalidSyntax'), undefined);
        }
      },
    );

    app.setErrorHandler((error: FastifyError | Error, request, reply) => {
      if (error instanceof ScimError) return sendError(reply, error);
      const status = (error as FastifyError).statusCode;
      if ((error as FastifyError).code?.startsWith('FST_') && status && status < 500) {
        return sendError(
          reply,
          new ScimError(
            status,
            status === 415
              ? 'Send the body as application/scim+json.'
              : status === 413
                ? 'The body is too large.'
                : 'The request is not valid.',
            status === 400 ? 'invalidSyntax' : undefined,
          ),
        );
      }
      request.log.error({ err: error }, 'scim request failed');
      return sendError(reply, new ScimError(500, 'Something went wrong on our side. Try again.'));
    });
    app.setNotFoundHandler((_request, reply) =>
      sendError(reply, new ScimError(404, 'No SCIM endpoint at this address.')),
    );

    app.addHook('onRequest', async (request, reply) => {
      if (request.routeOptions.config.scimPublic) return;
      const match = BEARER.exec(request.headers.authorization ?? '');
      const principal = match?.[1] ? await options.authenticateScim(match[1]) : null;
      if (!principal) {
        reply.header('www-authenticate', 'Bearer realm="weir-scim"');
        throw new ScimError(401, 'The SCIM token is missing, revoked, expired or not valid.');
      }
      const wait = limiter.take(principal.tokenId, options.now().getTime());
      if (wait > 0) {
        reply.header('retry-after', String(wait));
        throw new ScimError(429, 'Too many requests for this SCIM token. Try again shortly.');
      }
      request.scimPrincipal = principal;
    });

    app.addHook('onResponse', async (request) => {
      const principal = request.scimPrincipal;
      if (!principal) return;
      try {
        await options.recordScimUse(principal);
      } catch (error) {
        request.log.warn({ err: error, tokenId: principal.tokenId }, 'recording SCIM use failed');
      }
    });

    const open = { config: { scimPublic: true } };

    // --- Discovery (RFC 7644 §4) -----------------------------------------------------------
    app.get('/ServiceProviderConfig', open, async (_request, reply) =>
      send(reply, 200, scimServiceProviderConfig(base)),
    );
    app.get('/ResourceTypes', open, async (_request, reply) => {
      const types = scimResourceTypes(base);
      return send(reply, 200, {
        schemas: [SCIM_SCHEMAS.list],
        totalResults: types.length,
        startIndex: 1,
        itemsPerPage: types.length,
        Resources: types,
      });
    });
    app.get('/ResourceTypes/:id', open, async (request, reply) => {
      const type = scimResourceTypes(base).find((t) => t.id === idOf(request));
      if (!type) throw new ScimError(404, 'Resource type not found.');
      return send(reply, 200, type);
    });
    app.get('/Schemas', open, async (_request, reply) => {
      const schemas = scimSchemas(base);
      return send(reply, 200, {
        schemas: [SCIM_SCHEMAS.list],
        totalResults: schemas.length,
        startIndex: 1,
        itemsPerPage: schemas.length,
        Resources: schemas,
      });
    });
    app.get('/Schemas/:id', open, async (request, reply) => {
      const schema = scimSchemas(base).find((s) => s.id === idOf(request));
      if (!schema) throw new ScimError(404, 'Schema not found.');
      return send(reply, 200, schema);
    });

    // --- Users -----------------------------------------------------------------------------
    app.get('/Users', async (request, reply) =>
      send(reply, 200, await listScimUsers(principalOf(request), query(request), base)),
    );
    app.get('/Users/:id', async (request, reply) =>
      send(reply, 200, await getScimUser(principalOf(request), idOf(request), base)),
    );
    app.post('/Users', async (request, reply) => {
      const result = await createScimUser(principalOf(request), request.body, base);
      reply.header('location', result.resource.meta.location);
      return send(reply, 201, result.resource);
    });
    app.put('/Users/:id', async (request, reply) =>
      send(
        reply,
        200,
        await replaceScimUser(principalOf(request), idOf(request), request.body, base),
      ),
    );
    app.patch('/Users/:id', async (request, reply) =>
      send(
        reply,
        200,
        await patchScimUser(principalOf(request), idOf(request), request.body, base),
      ),
    );
    app.delete('/Users/:id', async (request, reply) => {
      await deleteScimUser(principalOf(request), idOf(request));
      return reply.code(204).send();
    });

    // --- Groups ----------------------------------------------------------------------------
    app.get('/Groups', async (request, reply) =>
      send(reply, 200, await listScimGroups(principalOf(request), query(request), base)),
    );
    app.get('/Groups/:id', async (request, reply) =>
      send(
        reply,
        200,
        await getScimGroup(principalOf(request), idOf(request), query(request), base),
      ),
    );
    app.post('/Groups', async (request, reply) => {
      const group = await createScimGroup(principalOf(request), request.body, base);
      reply.header('location', group.meta.location);
      return send(reply, 201, group);
    });
    app.put('/Groups/:id', async (request, reply) =>
      send(
        reply,
        200,
        await replaceScimGroup(principalOf(request), idOf(request), request.body, base),
      ),
    );
    app.patch('/Groups/:id', async (request, reply) =>
      send(
        reply,
        200,
        await patchScimGroup(principalOf(request), idOf(request), request.body, base),
      ),
    );
    app.delete('/Groups/:id', async (request, reply) => {
      await deleteScimGroup(principalOf(request), idOf(request));
      return reply.code(204).send();
    });
  };
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** SCIM discovery documents need no token. */
    scimPublic?: boolean;
  }
}
