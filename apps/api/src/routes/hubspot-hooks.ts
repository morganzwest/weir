// HubSpot webhooks for instant delivery (D-238): POST /v1/hooks/hubspot/{connectionId}. HubSpot
// calls it when a conversation gets a new message or a ticket is created; core checks the v3
// signature (X-HubSpot-Signature-v3 over method, URL, body and X-HubSpot-Request-Timestamp, five
// minutes, constant-time) with the connection's client secret and queues a sync job per thread or
// ticket, so the answer is quick and nothing from HubSpot is read here. Not a public API
// operation (no operationId): the URL is pasted into the HubSpot app's webhook settings.
//
// The body is read raw (the signature covers the exact bytes). A refused call stores nothing and
// is logged with the connection ID and reason only.
//
// D-313: Weir's HubSpot app (one per deployment) calls three more URLs, each signed with the app's
// client secret (WEIR_HUBSPOT_CLIENT_SECRET); without it they answer 404:
// - POST /v1/hooks/hubspot/app: the app's webhooks for every installed account, routed by portal
//   to that portal's "Connect with HubSpot" connections (same answers as above, but an unknown
//   portal is 200 so HubSpot does not retry).
// - POST /v1/hooks/hubspot/actions/create-event: the "Create Weir event" workflow action. 200 with
//   HubSpot's `outputFields` for accepted and refused events alike (refusals FAIL_CONTINUE), 429
//   with Retry-After for the gateway's rate limit, 5xx only for transient failures.
// - POST /v1/hooks/hubspot/actions/create-event/workspaces: the action's "Weir workspace" options.

import type {
  HubspotAppCall,
  HubspotAppWebhookResult,
  HubspotWebhookInput,
  HubspotWebhookResult,
  HubspotWorkflowActionResult,
  HubspotWorkflowOptionsResult,
} from '@weir/core';
import {
  HUBSPOT_APP_WEBHOOK_PATH,
  HUBSPOT_CREATE_EVENT_ACTION_PATH,
  HUBSPOT_CREATE_EVENT_OPTIONS_PATH,
  INTEGRATION_LIMITS,
  NotFound,
  problemDetailsSchema,
  RateLimited,
  Unauthorized,
} from '@weir/schemas';
import { getMeter } from '@weir/telemetry';
import { errorCodes } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

type AppCall = Omit<HubspotAppCall, 'clientSecret'>;

export interface HubspotHookRoutesDeps {
  /** Verifies and queues one call (core receiveHubspotWebhook with the vault bound). */
  receiveHubspot: (input: Omit<HubspotWebhookInput, 'vault'>) => Promise<HubspotWebhookResult>;
  /**
   * D-313: the app's endpoints with its client secret bound (core receiveHubspotAppWebhook,
   * runHubspotCreateEventAction, hubspotWorkflowWorkspaceOptions); null when the deployment has no
   * HubSpot app (WEIR_HUBSPOT_CLIENT_SECRET unset).
   */
  hubspotApp: {
    receiveWebhook: (call: AppCall) => Promise<HubspotAppWebhookResult>;
    createEvent: (call: AppCall) => Promise<HubspotWorkflowActionResult>;
    workspaceOptions: (call: AppCall) => Promise<HubspotWorkflowOptionsResult>;
  } | null;
  /** Public origins HubSpot may have called (the api and hooks hosts), without a trailing slash. */
  hookOrigins: readonly string[];
  now: () => Date;
}

const COPY = {
  notFound: 'No HubSpot webhook at this address.',
  appNotSetUp: 'Weir’s HubSpot app is not set up on this server.',
  rateLimited: 'The workspace is over its event rate limit. HubSpot will try again.',
  unauthorized: 'The HubSpot signature is missing, expired or does not match.',
} as const;

const problem = (description: string) => problemDetailsSchema.describe(description);

export function hubspotHookRoutes(deps: HubspotHookRoutesDeps): FastifyPluginAsyncZod {
  return async (app) => {
    // Raw bytes for the signature; scoped to this route by encapsulation.
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: INTEGRATION_LIMITS.webhookBodyMaxBytes },
      (_request, body, done) => done(null, body),
    );
    const rejected = getMeter('@weir/api').createCounter('weir_hubspot_hook_rejected_total', {
      description: 'HubSpot webhook calls refused before anything was queued (D-238)',
    });

    app.post(
      '/v1/hooks/hubspot/:connectionId',
      {
        schema: {
          tags: ['Webhooks'],
          params: z.object({ connectionId: z.string().max(40) }),
          headers: z
            .object({
              'x-hubspot-signature-v3': z.string().max(200).optional(),
              'x-hubspot-request-timestamp': z.string().max(20).optional(),
            })
            .passthrough(),
          response: {
            200: z.object({ threads: z.number().int(), tickets: z.number().int() }),
            400: problem('The body is not a list of HubSpot webhook events'),
            401: problem(COPY.unauthorized),
            404: problem(COPY.notFound),
          },
        },
      },
      async (request, reply) => {
        const raw = request.body instanceof Uint8Array ? request.body : new Uint8Array();
        const path = request.url;
        const origins = new Set([`${request.protocol}://${request.host}`, ...deps.hookOrigins]);
        const result = await deps.receiveHubspot({
          connectionId: request.params.connectionId,
          method: request.method,
          uris: [...origins].map((origin) => `${origin}${path}`),
          rawBody: raw,
          signature: request.headers['x-hubspot-signature-v3'],
          timestamp: request.headers['x-hubspot-request-timestamp'],
          now: deps.now(),
        });
        if (result.kind === 'not_found') {
          rejected.add(1, { reason: 'not_found' });
          throw new NotFound(COPY.notFound);
        }
        if (result.kind === 'unauthorized') {
          rejected.add(1, { reason: result.reason });
          request.log.warn(
            { connectionId: request.params.connectionId, reason: result.reason },
            'hubspot webhook signature refused',
          );
          throw new Unauthorized(COPY.unauthorized);
        }
        if (result.kind === 'invalid') {
          rejected.add(1, { reason: 'invalid' });
          throw new errorCodes.FST_ERR_CTP_INVALID_JSON_BODY();
        }
        return reply.code(200).send({ threads: result.threads, tickets: result.tickets });
      },
    );

    // D-313: the signed call as core reads it; the app's secret is bound by the server.
    const appCall = (request: {
      body: unknown;
      url: string;
      method: string;
      protocol: string;
      host: string;
      headers: Record<string, string | string[] | undefined>;
    }): AppCall => {
      const header = (name: string) => {
        const value = request.headers[name];
        return typeof value === 'string' ? value.slice(0, 200) : undefined;
      };
      const origins = new Set([`${request.protocol}://${request.host}`, ...deps.hookOrigins]);
      return {
        method: request.method,
        uris: [...origins].map((origin) => `${origin}${request.url}`),
        rawBody: request.body instanceof Uint8Array ? request.body : new Uint8Array(),
        headers: {
          v3: header('x-hubspot-signature-v3'),
          timestamp: header('x-hubspot-request-timestamp'),
          legacy: header('x-hubspot-signature'),
          version: header('x-hubspot-signature-version'),
        },
        now: deps.now(),
      };
    };
    const hubspotApp = () => {
      if (!deps.hubspotApp) throw new NotFound(COPY.appNotSetUp);
      return deps.hubspotApp;
    };
    const refuse = (
      request: { log: { warn: (o: object, m: string) => void } },
      route: string,
      reason: string,
    ): never => {
      rejected.add(1, { reason, route });
      request.log.warn({ route, reason }, 'hubspot app signature refused');
      throw new Unauthorized(COPY.unauthorized);
    };
    const invalid = (route: string): never => {
      rejected.add(1, { reason: 'invalid', route });
      throw new errorCodes.FST_ERR_CTP_INVALID_JSON_BODY();
    };

    app.post(
      HUBSPOT_APP_WEBHOOK_PATH,
      {
        schema: {
          tags: ['Webhooks'],
          response: {
            200: z.object({
              connections: z.number().int(),
              threads: z.number().int(),
              tickets: z.number().int(),
            }),
            400: problem('The body is not a list of HubSpot webhook events'),
            401: problem(COPY.unauthorized),
            404: problem(COPY.appNotSetUp),
          },
        },
      },
      async (request, reply) => {
        const result = await hubspotApp().receiveWebhook(appCall(request));
        if (result.kind === 'unauthorized') return refuse(request, 'app', result.reason);
        if (result.kind === 'invalid') return invalid('app');
        return reply.code(200).send({
          connections: result.connections,
          threads: result.threads,
          tickets: result.tickets,
        });
      },
    );

    app.post(
      HUBSPOT_CREATE_EVENT_ACTION_PATH,
      {
        schema: {
          tags: ['Webhooks'],
          response: {
            200: z.object({
              outputFields: z.object({
                weir_event_id: z.string(),
                weir_status: z.enum(['accepted', 'refused']),
                weir_message: z.string(),
                hs_execution_state: z.enum(['SUCCESS', 'FAIL_CONTINUE']),
              }),
            }),
            400: problem('The body is not a HubSpot workflow action call'),
            401: problem(COPY.unauthorized),
            404: problem(COPY.appNotSetUp),
            429: problem('Weir asked HubSpot to try again later'),
          },
        },
      },
      async (request, reply) => {
        const result = await hubspotApp().createEvent(appCall(request));
        if (result.kind === 'unauthorized') return refuse(request, 'create_event', result.reason);
        if (result.kind === 'invalid') return invalid('create_event');
        if (result.kind === 'rate_limited') {
          throw new RateLimited(COPY.rateLimited, [], result.retryAfterSeconds);
        }
        return reply.code(200).send(result.response);
      },
    );

    app.post(
      HUBSPOT_CREATE_EVENT_OPTIONS_PATH,
      {
        schema: {
          tags: ['Webhooks'],
          response: {
            200: z.object({
              options: z.array(
                z.object({ label: z.string(), value: z.string(), description: z.string() }),
              ),
              searchable: z.boolean(),
            }),
            400: problem('The body is not a HubSpot options call'),
            401: problem(COPY.unauthorized),
            404: problem(COPY.appNotSetUp),
          },
        },
      },
      async (request, reply) => {
        const result = await hubspotApp().workspaceOptions(appCall(request));
        if (result.kind === 'unauthorized') return refuse(request, 'options', result.reason);
        if (result.kind === 'invalid') return invalid('options');
        return reply.code(200).send({ options: result.options, searchable: true });
      },
    );
  };
}

/** The origins HubSpot may call: the public api and, on a domain, its hooks host (D-13). */
export function hubspotHookOrigins(publicUrl: string): string[] {
  const origins = new Set<string>();
  try {
    const url = new URL(publicUrl);
    origins.add(url.origin);
    if (url.hostname.startsWith('api.')) {
      origins.add(
        `${url.protocol}//hooks.${url.hostname.slice(4)}${url.port ? `:${url.port}` : ''}`,
      );
    }
  } catch {
    // A malformed public URL leaves only the request's own origin.
  }
  return [...origins];
}
