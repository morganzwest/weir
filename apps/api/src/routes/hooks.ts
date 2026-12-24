// Signed inbound endpoints (SPEC §8 `POST /hooks/{workspace}/{endpoint}`, FR-113, SEC-08, D-13,
// D-124). T3.10 serves web chat channels: a guest message becomes `guest.message.received` through
// gateway.publish() (golden rule 2), and the widget polls the conversation's replies (with the
// replies agents are writing right now, D-272, so it can show them as they grow). A plain
// webhook (T7.7, D-165) publishes its JSON object body as its one event name; the same signed
// request sent again is answered with the first event and never published twice.
//
// The body is read raw (the signature covers the exact bytes) and parsed only after the
// signature is verified, so an unsigned caller makes the server do no more than one lookup and one
// HMAC. A refused signature stores nothing (D-124): it is logged with the webhook ID and reason and
// counted. Guest words are never logged.

import type {
  ReceivedGuestMessage,
  WebchatReply,
  WebchatReplyWriting,
  WebhookAuthResult,
  WebhookCredential,
  WebhookDeliveryResult,
} from '@weir/core';
import { blockedError } from '@weir/gateway';
import { HOOK_BODY_MAX_BYTES, NotFound, problemDetailsSchema, Unauthorized } from '@weir/schemas';
import { getMeter } from '@weir/telemetry';
import { errorCodes } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requireJsonBody, setRateLimitHeaders } from './events';

export interface HookRoutesDeps {
  /** Finds the endpoint and verifies the signature (core authenticateWebhookDelivery). */
  authenticateHook: (input: {
    workspaceId: string;
    slug: string;
    header: string | undefined;
    rawBody: Uint8Array;
    now: Date;
  }) => Promise<WebhookAuthResult>;
  /** Publishes a web chat message (core receiveWebchatMessage with the clock bound). */
  receiveWebchat: (webhook: WebhookCredential, body: unknown) => Promise<ReceivedGuestMessage>;
  /** Publishes a plain webhook delivery (core receiveWebhookDelivery with the clock bound). */
  receiveWebhook: (
    webhook: WebhookCredential,
    rawBody: Uint8Array,
    signedAt: number,
  ) => Promise<WebhookDeliveryResult>;
  /** Lists a conversation's replies (core listWebchatReplies). */
  listReplies: (
    webhook: WebhookCredential,
    query: unknown,
  ) => Promise<{ messages: WebchatReply[]; writing: WebchatReplyWriting[] }>;
  now: () => Date;
}

/** Copy of the endpoints (D-124). */
const HOOK_ROUTE_COPY = {
  notFound: 'No webhook at this address.',
  unauthorized: 'The signature is missing, expired or does not match.',
} as const;

const params = z.object({
  workspaceId: z.string().max(40).describe('The workspace ID (ws_…) from the webhook URL'),
  slug: z.string().max(60).describe('The webhook or web chat channel slug from its URL'),
});
const problem = (description: string) => problemDetailsSchema.describe(description);

const receivedSchema = z.object({
  eventId: z.string(),
  /** Web chat channels only. */
  conversationId: z.string().optional(),
  duplicate: z.boolean().optional(),
});

const repliesSchema = z.object({
  messages: z.array(z.object({ id: z.string(), text: z.string(), sentAt: z.string() })),
  writing: z
    .array(
      z.object({
        id: z.string().describe('The agent turn writing it (turn_…)'),
        text: z.string().describe('The reply so far'),
      }),
    )
    .describe(
      'Replies agents are writing right now, oldest first. Each is replaced by its message in `messages` once sent; poll about every second while this is not empty.',
    ),
});

const common = {
  tags: ['Webhooks'],
  params,
  headers: z
    .object({
      'weir-signature': z
        .string()
        .max(1_000)
        .optional()
        .describe(
          't=<unix seconds>,v1=<hex HMAC-SHA256 of {t}.{body}> with the endpoint signing secret; t within 5 minutes',
        ),
    })
    .passthrough(),
} as const;

/**
 * Parses the verified body. Malformed JSON gets the same 400 `invalid_json` problem as every other
 * route (Fastify's own error, which the error handler maps without echoing the body).
 */
function parseJson(raw: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new errorCodes.FST_ERR_CTP_INVALID_JSON_BODY();
  }
}

export function hookRoutes(deps: HookRoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    // Raw bytes for the signature; scoped to these routes by encapsulation.
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: HOOK_BODY_MAX_BYTES },
      (_request, body, done) => done(null, body),
    );
    const rejected = getMeter('@weir/api').createCounter('weir_hook_rejected_total', {
      description: 'Signed deliveries refused before they reached the gateway (D-124)',
    });

    /** The verified endpoint and the parsed body, or a thrown 404 or 401. */
    async function verified(
      request: { params: z.infer<typeof params>; headers: Record<string, unknown>; body: unknown },
      log: { warn: (o: object, m: string) => void },
    ) {
      const raw = request.body instanceof Uint8Array ? request.body : new Uint8Array();
      const header = request.headers['weir-signature'];
      const auth = await deps.authenticateHook({
        workspaceId: request.params.workspaceId,
        slug: request.params.slug,
        header: typeof header === 'string' ? header : undefined,
        rawBody: raw,
        now: deps.now(),
      });
      if (auth.kind === 'not_found') {
        rejected.add(1, { reason: 'not_found' });
        throw new NotFound(HOOK_ROUTE_COPY.notFound);
      }
      if (auth.kind === 'unauthorized') {
        rejected.add(1, { reason: auth.reason });
        log.warn({ webhookId: auth.webhookId, reason: auth.reason }, 'webhook signature refused');
        throw new Unauthorized(HOOK_ROUTE_COPY.unauthorized);
      }
      return { webhook: auth.webhook, raw, signedAt: auth.signedAt };
    }

    app.post(
      '/v1/hooks/:workspaceId/:slug',
      {
        schema: {
          ...common,
          operationId: 'receiveWebhook',
          summary: 'Deliver a signed message',
          description:
            'A webhook publishes its JSON object body as the event name it maps; a web chat channel publishes the guest message as guest.message.received. Sign `{t}.{body}` with HMAC-SHA256 and send `Weir-Signature: t=<unix>,v1=<hex>`; `t` must be within 5 minutes. The same signed request sent again answers 200 with the first event.',
          response: {
            200: receivedSchema.describe('A resend of a delivery already accepted'),
            202: receivedSchema.describe('Accepted'),
            401: problem('The signature is missing, expired or does not match'),
            404: problem('No webhook at this address'),
            409: problem(
              'The conversation belongs to another channel, or the same request is still being processed',
            ),
            413: problem('The body is larger than 64 KB'),
            415: problem('The body is not application/json'),
            400: problem('The request body is not valid JSON'),
            422: problem(
              'The body is not a JSON object or not a valid message, or a gateway check blocked it',
            ),
            429: problem('The rate limit blocked the message; wait for Retry-After seconds'),
          },
        },
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request, reply) => {
        const { webhook, raw, signedAt } = await verified(request, request.log);
        if (webhook.channel !== 'webchat') {
          parseJson(raw);
          const delivery = await deps.receiveWebhook(webhook, raw, signedAt);
          if (delivery.kind === 'replayed') {
            return reply.code(200).send({ eventId: delivery.eventId, duplicate: true });
          }
          const { result } = delivery;
          setRateLimitHeaders(reply, result);
          if (result.duplicateOf) {
            return reply.code(200).send({ eventId: result.duplicateOf, duplicate: true });
          }
          if (!result.accepted) throw blockedError(result, 'The gateway blocked the event.');
          return reply.code(202).send({ eventId: result.event.id });
        }
        const { result, conversationId } = await deps.receiveWebchat(webhook, parseJson(raw));
        setRateLimitHeaders(reply, result);
        if (result.duplicateOf) {
          return reply
            .code(200)
            .send({ eventId: result.duplicateOf, conversationId, duplicate: true });
        }
        if (!result.accepted) throw blockedError(result, 'The gateway blocked the message.');
        return reply.code(202).send({ eventId: result.event.id, conversationId });
      },
    );

    app.post(
      '/v1/hooks/:workspaceId/:slug/replies',
      {
        schema: {
          ...common,
          operationId: 'listWebchatReplies',
          summary: 'Read a conversation’s replies',
          description:
            'Replies sent into a conversation this channel started, oldest first, at most 50 after `after`, and the replies agents are writing into it right now. Signed like deliveries.',
          response: {
            200: repliesSchema.describe('Replies'),
            401: problem('The signature is missing, expired or does not match'),
            404: problem('No webhook at this address, or no conversation with that ID'),
            400: problem('The request body is not valid JSON'),
            415: problem('The body is not application/json'),
            422: problem('The body is not valid'),
          },
        },
        preValidation: requireJsonBody(app.httpErrors),
      },
      async (request) => {
        const { webhook, raw } = await verified(request, request.log);
        if (webhook.channel !== 'webchat') throw new NotFound(HOOK_ROUTE_COPY.notFound);
        return deps.listReplies(webhook, parseJson(raw));
      },
    );
  };
}
