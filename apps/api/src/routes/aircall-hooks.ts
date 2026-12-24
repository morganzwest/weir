// Aircall webhooks (D-351): POST /v1/hooks/aircall/{connectionId}. Weir creates this webhook in
// Aircall when a workspace connects an Aircall company; Aircall then calls it for ended calls,
// voicemails, tags and new contacts. Aircall does not sign its calls: each payload carries the
// webhook's own token, which core compares in constant time with the sealed copy before anything
// is published. Not a public API operation (no operationId).
//
// Answers follow Aircall's retry rules (any non-2xx is retried up to 50 times, then the webhook is
// turned off): 404 for an unknown connection or one without a webhook (one answer, so IDs cannot
// be probed), 401 for a missing or wrong token, 400 for a body that is not an Aircall payload, 429
// for the gateway's rate limit (Aircall tries again), and 200 otherwise, also for a paused
// connection or an event Weir does not read. A refused call stores nothing and is logged with the
// connection ID and reason only.

import type { AircallWebhookInput, AircallWebhookResult } from '@weir/core';
import {
  AIRCALL_LIMITS,
  NotFound,
  problemDetailsSchema,
  RateLimited,
  Unauthorized,
} from '@weir/schemas';
import { getMeter } from '@weir/telemetry';
import { errorCodes } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

export interface AircallHookRoutesDeps {
  /** Verifies and publishes one call (core receiveAircallWebhook with the vault bound). */
  receiveAircall: (input: Omit<AircallWebhookInput, 'vault'>) => Promise<AircallWebhookResult>;
  now: () => Date;
}

const COPY = {
  notFound: 'No Aircall webhook at this address.',
  unauthorized: 'The Aircall webhook token is missing or does not match.',
  invalid: 'The body is not an Aircall webhook payload.',
  rateLimited: 'The workspace is over its event rate limit. Aircall will try again.',
} as const;

const problem = (description: string) => problemDetailsSchema.describe(description);

export function aircallHookRoutes(deps: AircallHookRoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    // Raw bytes, read once and parsed by core; scoped to this route by encapsulation.
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: AIRCALL_LIMITS.webhookBodyMaxBytes },
      (_request, body, done) => done(null, body),
    );
    const rejected = getMeter('@weir/api').createCounter('weir_aircall_hook_rejected_total', {
      description: 'Aircall webhook calls refused before anything was published (D-351)',
    });

    app.post(
      '/v1/hooks/aircall/:connectionId',
      {
        schema: {
          tags: ['Webhooks'],
          params: z.object({ connectionId: z.string().max(40) }),
          response: {
            200: z.object({
              event: z.string().nullable(),
              duplicate: z.boolean(),
            }),
            400: problem(COPY.invalid),
            401: problem(COPY.unauthorized),
            404: problem(COPY.notFound),
            429: problem(COPY.rateLimited),
          },
        },
      },
      async (request, reply) => {
        const raw = request.body instanceof Uint8Array ? request.body : new Uint8Array();
        const result = await deps.receiveAircall({
          connectionId: request.params.connectionId,
          rawBody: raw,
          now: deps.now(),
        });
        switch (result.kind) {
          case 'not_found':
            rejected.add(1, { reason: 'not_found' });
            throw new NotFound(COPY.notFound);
          case 'unauthorized':
            rejected.add(1, { reason: result.reason });
            request.log.warn(
              { connectionId: request.params.connectionId, reason: result.reason },
              'aircall webhook token refused',
            );
            throw new Unauthorized(COPY.unauthorized);
          case 'invalid':
            rejected.add(1, { reason: 'invalid' });
            throw new errorCodes.FST_ERR_CTP_INVALID_JSON_BODY();
          case 'rate_limited':
            throw new RateLimited(COPY.rateLimited, [], 60);
          default:
            return reply.code(200).send({ event: result.event, duplicate: result.duplicate });
        }
      },
    );
  };
}
