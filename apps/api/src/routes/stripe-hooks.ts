// Stripe webhooks (D-350): POST /v1/hooks/stripe/{connectionId}. Weir created this endpoint in the
// connected Stripe account, so Stripe calls it for the events the connection publishes. Core
// checks the `Stripe-Signature` header (HMAC-SHA256 over `<t>.<raw body>` with the endpoint's
// signing secret, five minutes, constant-time) and publishes the Weir event through the gateway,
// with Stripe's event ID as the idempotency key. Not a public API operation (no operationId).
//
// Answers: 200 for accepted, duplicate, ignored and refused events alike (Stripe should not retry
// them); 429 with Retry-After for the workspace's rate limit and 5xx for transient failures, which
// Stripe retries with backoff; 401 for a missing, expired or wrong signature; 404 for an unknown
// connection; 400 for a signed body that is not a Stripe event. A refused call stores nothing and
// is logged with the connection ID and reason only; the body is never logged.

import type { StripeWebhookInput, StripeWebhookResult } from '@weir/core';
import {
  NotFound,
  problemDetailsSchema,
  RateLimited,
  STRIPE_LIMITS,
  Unauthorized,
} from '@weir/schemas';
import { getMeter } from '@weir/telemetry';
import { errorCodes } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

export interface StripeHookRoutesDeps {
  /** Verifies and publishes one call (core receiveStripeWebhook with the vault bound). */
  receiveStripe: (input: Omit<StripeWebhookInput, 'vault'>) => Promise<StripeWebhookResult>;
  now: () => Date;
}

const COPY = {
  notFound: 'No Stripe webhook at this address.',
  unauthorized: 'The Stripe signature is missing, expired or does not match.',
  rateLimited: 'The workspace is over its event rate limit. Stripe will try again.',
} as const;

const problem = (description: string) => problemDetailsSchema.describe(description);

export function stripeHookRoutes(deps: StripeHookRoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    // Raw bytes for the signature; scoped to this route by encapsulation.
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: STRIPE_LIMITS.webhookBodyMaxBytes },
      (_request, body, done) => done(null, body),
    );
    const meter = getMeter('@weir/api');
    const rejected = meter.createCounter('weir_stripe_hook_rejected_total', {
      description: 'Stripe webhook calls refused before anything was published (D-350)',
    });
    const received = meter.createCounter('weir_stripe_hook_received_total', {
      description: 'Stripe webhook calls verified, by outcome (D-350)',
    });

    app.post(
      '/v1/hooks/stripe/:connectionId',
      {
        schema: {
          tags: ['Webhooks'],
          params: z.object({ connectionId: z.string().max(40) }),
          headers: z.object({ 'stripe-signature': z.string().max(2000).optional() }).passthrough(),
          response: {
            200: z.object({
              status: z.enum(['accepted', 'duplicate', 'ignored', 'refused']),
              eventId: z.string().nullable(),
            }),
            400: problem('The body is not a Stripe event'),
            401: problem(COPY.unauthorized),
            404: problem(COPY.notFound),
            429: problem('Weir asked Stripe to try again later'),
          },
        },
      },
      async (request, reply) => {
        const raw = request.body instanceof Uint8Array ? request.body : new Uint8Array();
        const result = await deps.receiveStripe({
          connectionId: request.params.connectionId,
          rawBody: raw,
          signature: request.headers['stripe-signature'],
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
              'stripe webhook signature refused',
            );
            throw new Unauthorized(COPY.unauthorized);
          case 'invalid':
            rejected.add(1, { reason: 'invalid' });
            throw new errorCodes.FST_ERR_CTP_INVALID_JSON_BODY();
          case 'rate_limited':
            received.add(1, { outcome: 'rate_limited' });
            throw new RateLimited(COPY.rateLimited, [], result.retryAfterSeconds);
          case 'ignored':
            received.add(1, { outcome: `ignored_${result.reason}` });
            return reply.code(200).send({ status: 'ignored', eventId: null });
          case 'refused':
            received.add(1, { outcome: 'refused' });
            return reply.code(200).send({ status: 'refused', eventId: result.eventId });
          case 'accepted':
            received.add(1, { outcome: result.duplicate ? 'duplicate' : 'accepted' });
            return reply.code(200).send({
              status: result.duplicate ? 'duplicate' : 'accepted',
              eventId: result.eventId,
            });
        }
      },
    );
  };
}
