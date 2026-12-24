// POST /v1/events (SPEC §8, FR-20, FR-22..24, D-86, D-87, D-131): publish an event with an API key
// that has `events:write`. Every event goes through gateway.publish() (golden rule 2); the route
// only maps the request to a publish input and the result to 202, 422 or 429, with the
// `RateLimit-*` headers of the tighter rate limit bucket.

import type { HttpErrors } from '@fastify/sensible';
import type { ApiCaller, ApiKeyRequestContext } from '@weir/core';
import { blockedError, type PublishInput, type PublishResult } from '@weir/gateway';
import {
  problemDetailsSchema,
  publishEventAcceptedSchema,
  publishEventBodySchema,
  publishEventHeadersSchema,
} from '@weir/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

export interface EventRoutesDeps {
  /** gateway.publish() with its collaborators bound (clock, router). */
  publish: (tenant: ApiKeyRequestContext['tenant'], input: PublishInput) => Promise<PublishResult>;
  /** How a key-authenticated request acts (core apiKeyRequestContext). */
  requestContext: (key: ApiCaller) => ApiKeyRequestContext;
}

/** `application/json`, with or without parameters such as charset. */
const JSON_MEDIA_TYPE = /^application\/json\s*(;|$)/i;

/**
 * preValidation hook: Fastify would also parse text/plain, but this route takes JSON only (D-87).
 * It throws an http error for the error handler to render once; it never sends on the reply.
 */
export function requireJsonBody(httpErrors: HttpErrors) {
  return async (request: FastifyRequest): Promise<void> => {
    if (!JSON_MEDIA_TYPE.test(request.headers['content-type'] ?? '')) {
      throw httpErrors.unsupportedMediaType('Send the body as application/json.');
    }
  };
}

const problem = (description: string) => problemDetailsSchema.describe(description);

/**
 * `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds) for the tighter of the
 * event's rate limit buckets (SPEC §8, D-131). The error handler adds `Retry-After` to a 429.
 */
export function setRateLimitHeaders(reply: FastifyReply, result: PublishResult): void {
  const limit = result.rateLimit;
  if (!limit) return;
  reply.header('ratelimit-limit', String(limit.limit));
  reply.header('ratelimit-remaining', String(limit.remaining));
  reply.header('ratelimit-reset', String(limit.resetSeconds));
}

/** OpenAPI-ready schema (D-87): operation, security and every response are declared. */
export const publishEventSchema = {
  operationId: 'publishEvent',
  summary: 'Send an event',
  description:
    'Publishes an event through the gateway checks. Accepted events are stored, written to the ledger and routed; blocked events are stored with their reason and returned as 422, or 429 with Retry-After when the rate limit blocked them.',
  tags: ['Events'],
  security: [{ bearerAuth: [] }],
  headers: publishEventHeadersSchema,
  body: publishEventBodySchema,
  response: {
    202: publishEventAcceptedSchema.describe(
      'Accepted: the event, the runs it started and every check',
    ),
    400: problem('The body or headers are not valid'),
    401: problem('No API key, or the key is not valid, revoked or expired'),
    403: problem('The API key does not have the events:write scope'),
    415: problem('The body is not application/json'),
    422: problem(
      'A gateway check blocked the event (checks, eventId, duplicateOf), or the event could not be formed',
    ),
    429: problem(
      'The Rate limit check blocked the event (checks, eventId, retryAfter); wait for Retry-After seconds',
    ),
  },
} as const;

export function eventRoutes(deps: EventRoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/v1/events',
      {
        config: { apiKeyScope: 'events:write' },
        schema: publishEventSchema,
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request, reply) => {
        const key = request.apiKey;
        // The onRequest hook guarantees a key on this route; this only satisfies the types.
        if (!key) throw new Error('API key authentication did not run.');
        const { tenant, principal, source } = deps.requestContext(key);
        const { name, data, correlationId, causationId } = request.body;
        const idempotencyKey = request.headers['idempotency-key'];

        const result = await deps.publish(tenant, {
          workspaceId: key.workspaceId,
          name,
          data,
          source,
          principal,
          // Both are TypeIDs with the right prefix: the body schema checked them.
          ...(correlationId === undefined
            ? {}
            : { correlationId: correlationId as NonNullable<PublishInput['correlationId']> }),
          ...(causationId === undefined
            ? {}
            : { causationId: causationId as NonNullable<PublishInput['causationId']> }),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        });

        setRateLimitHeaders(reply, result);
        if (!result.accepted) throw blockedError(result);
        return reply.code(202).send({
          event: result.event,
          runs: result.routed.runIds.map((id) => ({ id })),
          checks: result.checks,
        });
      },
    );
  };
}
