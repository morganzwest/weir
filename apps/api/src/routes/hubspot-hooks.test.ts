// Contract tests for the HubSpot webhook endpoint (D-238) with Fastify inject and a fake core:
// raw bytes and headers reach core, the candidate URLs include the hooks host, and 404/401/400/200
// map from core's answers. Nothing from the body reaches the log.

import { Writable } from 'node:stream';
import type {
  HubspotAppCall,
  HubspotAppWebhookResult,
  HubspotWebhookInput,
  HubspotWebhookResult,
  HubspotWorkflowActionResult,
  HubspotWorkflowOptionsResult,
} from '@weir/core';
import { createLogger } from '@weir/telemetry';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../server';
import { hubspotHookOrigins } from './hubspot-hooks';

const logLines: string[] = [];
const logger = createLogger({
  serviceName: 'weir-api-test',
  level: 'debug',
  destination: new Writable({
    write(chunk, _encoding, callback) {
      logLines.push(String(chunk));
      callback();
    },
  }),
});

const HSC = 'hsc_01kbqz3t5ee8j9w0r5w1y2z3a4';
const NOW = new Date('2026-12-08T10:00:00.000Z');
const BODY = JSON.stringify([
  {
    subscriptionType: 'conversation.newMessage',
    portalId: 1001,
    objectId: 77,
    messageType: 'MESSAGE',
  },
]);

let answer: HubspotWebhookResult = { kind: 'accepted', threads: 1, tickets: 0 };
const receiveHubspot = vi.fn(
  async (_input: Omit<HubspotWebhookInput, 'vault'>): Promise<HubspotWebhookResult> => answer,
);

type AppCall = Omit<HubspotAppCall, 'clientSecret'>;
let appWebhook: HubspotAppWebhookResult = {
  kind: 'accepted',
  connections: 1,
  threads: 1,
  tickets: 0,
};
let action: HubspotWorkflowActionResult = { kind: 'invalid' };
let options: HubspotWorkflowOptionsResult = { kind: 'options', options: [] };
const hubspotApp = {
  receiveWebhook: vi.fn(async (_call: AppCall) => appWebhook),
  createEvent: vi.fn(async (_call: AppCall) => action),
  workspaceOptions: vi.fn(async (_call: AppCall) => options),
};

let app: FastifyInstance;
let bare: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({
    logger,
    clock: { now: () => NOW } as never,
    publicUrl: 'https://api.weir.example',
    deps: { receiveHubspot, hubspotApp },
  });
  await app.ready();
  // No HubSpot app on this server (WEIR_HUBSPOT_CLIENT_SECRET unset).
  bare = await buildServer({
    logger,
    clock: { now: () => NOW } as never,
    publicUrl: 'https://api.weir.example',
    deps: { receiveHubspot },
  });
  await bare.ready();
});

afterAll(async () => {
  await app.close();
  await bare.close();
});

beforeEach(() => {
  answer = { kind: 'accepted', threads: 1, tickets: 0 };
  receiveHubspot.mockClear();
  for (const fn of Object.values(hubspotApp)) fn.mockClear();
  logLines.length = 0;
});

const call = (payload = BODY, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: `/v1/hooks/hubspot/${HSC}`,
    headers: {
      host: 'hooks.weir.example',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
      'x-hubspot-signature-v3': 'c2lnbmF0dXJl',
      'x-hubspot-request-timestamp': String(NOW.getTime()),
      ...headers,
    },
    payload,
  });

describe('POST /v1/hooks/hubspot/{connectionId} (D-238)', () => {
  it('hands core the exact bytes, the headers and every URL HubSpot may have signed', async () => {
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ threads: 1, tickets: 0 });
    const input = receiveHubspot.mock.calls[0]?.[0];
    expect(input?.connectionId).toBe(HSC);
    expect(input?.method).toBe('POST');
    expect(Buffer.from(input?.rawBody ?? new Uint8Array()).toString('utf8')).toBe(BODY);
    expect(input?.signature).toBe('c2lnbmF0dXJl');
    expect(input?.timestamp).toBe(String(NOW.getTime()));
    expect(input?.now).toEqual(NOW);
    expect(input?.uris).toEqual(
      expect.arrayContaining([
        `https://hooks.weir.example/v1/hooks/hubspot/${HSC}`,
        `https://api.weir.example/v1/hooks/hubspot/${HSC}`,
      ]),
    );
  });

  it('answers 404 for an unknown connection or one with webhooks off', async () => {
    answer = { kind: 'not_found' };
    expect((await call()).statusCode).toBe(404);
  });

  it('answers 401 for a refused signature and logs only the connection and reason', async () => {
    answer = { kind: 'unauthorized', reason: 'mismatch' };
    const res = await call();
    expect(res.statusCode).toBe(401);
    const log = logLines.join('\n');
    expect(log).toContain('hubspot webhook signature refused');
    expect(log).toContain(HSC);
    expect(log).not.toContain('conversation.newMessage');
  });

  it('answers 400 for a signed body that is not HubSpot’s event list', async () => {
    answer = { kind: 'invalid' };
    expect((await call('{"not":"a list"}')).statusCode).toBe(400);
  });

  it('refuses bodies over 256 KB before core is called', async () => {
    const res = await call(JSON.stringify([{ pad: 'x'.repeat(300 * 1024) }]));
    expect(res.statusCode).toBe(413);
    expect(receiveHubspot).not.toHaveBeenCalled();
  });
});

const acceptedResponse = (id: string) => ({
  outputFields: {
    weir_event_id: id,
    weir_status: 'accepted' as const,
    weir_message: 'Weir accepted the event.',
    hs_execution_state: 'SUCCESS' as const,
  },
});
const accepted = (id: string): HubspotWorkflowActionResult => ({
  kind: 'answer',
  response: acceptedResponse(id),
});

const appPost = (server: FastifyInstance, url: string, payload: string, headers = {}) =>
  server.inject({
    method: 'POST',
    url,
    headers: {
      host: 'hooks.weir.example',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
      'x-hubspot-signature-v3': 'djM=',
      'x-hubspot-request-timestamp': String(NOW.getTime()),
      ...headers,
    },
    payload,
  });

describe('Weir’s HubSpot app (D-313)', () => {
  const ACTION = '/v1/hooks/hubspot/actions/create-event';
  const ACTION_BODY = JSON.stringify({
    callbackId: 'ap-1',
    origin: { portalId: 1001 },
    object: { properties: { email: 'sam@weir.example' } },
    inputFields: { event_type: 'guest.vip' },
  });

  it('answers 404 on every app route when the server has no HubSpot app', async () => {
    for (const url of ['/v1/hooks/hubspot/app', ACTION, `${ACTION}/workspaces`]) {
      expect((await appPost(bare, url, '[]')).statusCode).toBe(404);
    }
  });

  it('hands the app webhook the exact bytes, every signature header and URL', async () => {
    appWebhook = { kind: 'accepted', connections: 2, threads: 1, tickets: 1 };
    const res = await appPost(app, '/v1/hooks/hubspot/app', BODY);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ connections: 2, threads: 1, tickets: 1 });
    const call = hubspotApp.receiveWebhook.mock.calls[0]?.[0];
    expect(Buffer.from(call?.rawBody ?? new Uint8Array()).toString('utf8')).toBe(BODY);
    expect(call?.headers).toEqual({
      v3: 'djM=',
      timestamp: String(NOW.getTime()),
      legacy: undefined,
      version: undefined,
    });
    expect(call?.uris).toEqual(
      expect.arrayContaining([
        'https://hooks.weir.example/v1/hooks/hubspot/app',
        'https://api.weir.example/v1/hooks/hubspot/app',
      ]),
    );
    // A portal nobody connected is still a 200, so HubSpot does not retry.
    appWebhook = { kind: 'accepted', connections: 0, threads: 0, tickets: 0 };
    expect((await appPost(app, '/v1/hooks/hubspot/app', BODY)).statusCode).toBe(200);
  });

  it('answers 401 and 400 for refused app webhooks, logging the reason only', async () => {
    appWebhook = { kind: 'unauthorized', reason: 'expired' };
    expect((await appPost(app, '/v1/hooks/hubspot/app', BODY)).statusCode).toBe(401);
    expect(logLines.join('\n')).toContain('hubspot app signature refused');
    expect(logLines.join('\n')).not.toContain('conversation.newMessage');
    appWebhook = { kind: 'invalid' };
    expect((await appPost(app, '/v1/hooks/hubspot/app', '{}')).statusCode).toBe(400);
  });

  it('answers the workflow action with HubSpot’s output fields, accepted or refused', async () => {
    action = accepted('evt_1');
    const ok = await appPost(app, ACTION, ACTION_BODY, {
      'x-hubspot-signature-v3': '',
      'x-hubspot-signature': 'ab'.repeat(32),
      'x-hubspot-signature-version': 'v2',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual(acceptedResponse('evt_1'));
    expect(hubspotApp.createEvent.mock.calls[0]?.[0].headers).toMatchObject({
      legacy: 'ab'.repeat(32),
      version: 'v2',
    });
    action = {
      kind: 'answer',
      response: {
        outputFields: {
          weir_event_id: '',
          weir_status: 'refused',
          weir_message: 'Weir refused the event. Schema validation failed: nights',
          hs_execution_state: 'FAIL_CONTINUE',
        },
      },
    };
    const refused = await appPost(app, ACTION, ACTION_BODY);
    expect(refused.statusCode).toBe(200);
    expect(refused.json().outputFields.hs_execution_state).toBe('FAIL_CONTINUE');
    // Nothing from the body reaches the log.
    expect(logLines.join('\n')).not.toContain('sam@weir.example');
  });

  it('answers 429 with Retry-After for the rate limit, 401 and 400 for bad calls', async () => {
    action = { kind: 'rate_limited', retryAfterSeconds: 7 };
    const limited = await appPost(app, ACTION, ACTION_BODY);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('7');
    action = { kind: 'unauthorized', reason: 'mismatch' };
    expect((await appPost(app, ACTION, ACTION_BODY)).statusCode).toBe(401);
    action = { kind: 'invalid' };
    expect((await appPost(app, ACTION, '{}')).statusCode).toBe(400);
  });

  it('answers 5xx when core fails, so HubSpot retries', async () => {
    hubspotApp.createEvent.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await appPost(app, ACTION, ACTION_BODY)).statusCode).toBeGreaterThanOrEqual(500);
  });

  it('lists the workspace options, searchable', async () => {
    options = {
      kind: 'options',
      options: [{ label: 'Lakeside', value: 'ws_1', description: 'Acme stays' }],
    };
    const res = await appPost(app, `${ACTION}/workspaces`, '{"origin":{"portalId":1001}}');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      options: [{ label: 'Lakeside', value: 'ws_1', description: 'Acme stays' }],
      searchable: true,
    });
  });

  it('refuses app bodies over 256 KB before core is called', async () => {
    const res = await appPost(app, ACTION, JSON.stringify({ pad: 'x'.repeat(300 * 1024) }));
    expect(res.statusCode).toBe(413);
    expect(hubspotApp.createEvent).not.toHaveBeenCalled();
  });
});

describe('hubspotHookOrigins', () => {
  it('adds the hooks host of an api host', () => {
    expect(hubspotHookOrigins('https://api.weir.example')).toEqual([
      'https://api.weir.example',
      'https://hooks.weir.example',
    ]);
    expect(hubspotHookOrigins('http://127.0.0.1:3001')).toEqual(['http://127.0.0.1:3001']);
    expect(hubspotHookOrigins('not a url')).toEqual([]);
  });
});
