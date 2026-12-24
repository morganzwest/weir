// Contract tests for POST /v1/events and API key authentication (SPEC §8, SEC-04, D-86, D-87),
// with Fastify inject and fake collaborators. apps/api/src/events.int.test.ts runs the same route
// against Postgres.

import { Writable } from 'node:stream';
import { type ApiKeyAuthResult, type AuthenticatedApiKey, apiKeyRequestContext } from '@weir/core';
import type { PublishInput, PublishResult } from '@weir/gateway';
import {
  type EventCheck,
  PROBLEM_CONTENT_TYPE,
  problemDetailsSchema,
  publishEventAcceptedSchema,
  ValidationFailed,
  type WeirEvent,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyAuthDeps } from '../plugins/api-key-auth';
import { buildServer } from '../server';
import { publishEventSchema, requireJsonBody } from './events';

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

const ORG = 'org_01kbqz3t5ee8j9w0r5w1y2z3a4';
const WS = 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4';
const KEY_ID = 'key_01kbqz3t5ee8j9w0r5w1y2z3a4';
const EVT = 'evt_01kbqz3t5ee8j9w0r5w1y2z3a5';
const EARLIER = 'evt_01kbqz3t5ee8j9w0r5w1y2z3a0';
const COR = 'cor_01kbqz3t5ee8j9w0r5w1y2z3a4';

const SECRET = `cdt_8f2a${'k'.repeat(36)}`;
const READ_ONLY = `cdt_09bd${'m'.repeat(36)}`;
const REVOKED = `cdt_77aa${'n'.repeat(36)}`;
const EXPIRED = `cdt_c41e${'p'.repeat(36)}`;

function key(scopes: AuthenticatedApiKey['scopes'], prefix: string): AuthenticatedApiKey {
  return {
    id: KEY_ID as AuthenticatedApiKey['id'],
    orgId: ORG as AuthenticatedApiKey['orgId'],
    workspaceId: WS as AuthenticatedApiKey['workspaceId'],
    prefix,
    scopes,
    expiresAt: null,
  };
}

const KEYS: Record<string, ApiKeyAuthResult> = {
  [SECRET]: { ok: true, key: key(['events:write', 'contracts:call'], SECRET.slice(0, 12)) },
  [READ_ONLY]: { ok: true, key: key(['runs:read', 'ledger:read'], READ_ONLY.slice(0, 12)) },
  [REVOKED]: { ok: false, reason: 'revoked' },
  [EXPIRED]: { ok: false, reason: 'expired' },
};

const PASSED: EventCheck[] = [
  { k: 'Authentication', ok: true, d: 'API key' },
  { k: 'Schema', ok: true, d: 'Not applicable yet: contracts are not available' },
  { k: 'Permission', ok: true, d: 'Not applicable yet: contract grants are not available' },
  { k: 'Budget', ok: true, d: 'Not an agent source' },
  { k: 'Rate limit', ok: true, d: '599 of 600 left this minute; 299 of 300 left for this API key' },
  { k: 'Hop limit', ok: true, d: '0 of 8' },
  { k: 'Agent chain', ok: true, d: 'Not an agent source' },
  { k: 'Idempotency', ok: true, d: 'No earlier event with this key' },
];

const DUPLICATE: EventCheck[] = [
  ...PASSED.slice(0, 7),
  { k: 'Idempotency', ok: false, d: `Duplicate of ${EARLIER}` },
];

function storedEvent(input: PublishInput, patch: Partial<WeirEvent> = {}): WeirEvent {
  return {
    id: EVT,
    orgId: ORG,
    workspaceId: input.workspaceId,
    ts: '2026-12-05T10:00:00.000Z',
    name: input.name,
    data: input.data ?? {},
    source: input.source,
    correlationId: input.correlationId ?? COR,
    causationId: input.causationId ?? null,
    hop: 0,
    status: 'accepted',
    reason: null,
    checks: PASSED,
    contractId: null,
    contractVersion: null,
    idempotencyKey: input.idempotencyKey ?? null,
    test: false,
    meta: {},
    ...patch,
  };
}

type PublishMode = 'accept' | 'duplicate' | 'hop' | 'invalid' | 'rate';
let mode: PublishMode = 'accept';

const publish = vi.fn(async (_tenant: unknown, input: PublishInput): Promise<PublishResult> => {
  const route = { runIds: [], turnIds: [], resumedRunIds: [] };
  if (mode === 'invalid') {
    throw new ValidationFailed(
      'The event could not be published. Fix the fields listed in errors.',
      [{ path: 'causationId', message: 'Causation event not found in this workspace' }],
    );
  }
  if (mode === 'duplicate') {
    const reason = `Duplicate: same idempotency key as ${EARLIER} within 60 minutes`;
    const event = storedEvent(input, { status: 'blocked', reason, checks: DUPLICATE });
    return {
      event,
      accepted: false,
      checks: DUPLICATE,
      duplicateOf: EARLIER as never,
      routed: route,
      ledgerSeq: 3,
    };
  }
  if (mode === 'hop') {
    const checks: EventCheck[] = [
      ...PASSED.slice(0, 5),
      { k: 'Hop limit', ok: false, d: '9 of 8' },
      { k: 'Agent chain', ok: null, d: 'Skipped' },
      { k: 'Idempotency', ok: null, d: 'Skipped' },
    ];
    const reason = 'Hop limit exceeded (9 of 8): possible loop between flows or agents';
    const event = storedEvent(input, { status: 'blocked', reason, checks });
    return { event, accepted: false, checks, duplicateOf: null, routed: route, ledgerSeq: 4 };
  }
  if (mode === 'rate') {
    const checks: EventCheck[] = [
      ...PASSED.slice(0, 4),
      {
        k: 'Rate limit',
        ok: false,
        d: 'No capacity left for this API key: 300 events per minute. Try again in 1 s',
      },
      { k: 'Hop limit', ok: null, d: 'Skipped' },
      { k: 'Agent chain', ok: null, d: 'Skipped' },
      { k: 'Idempotency', ok: null, d: 'Skipped' },
    ];
    const reason = 'Rate limit reached for this API key: 300 events per minute';
    const event = storedEvent(input, { status: 'blocked', reason, checks });
    return {
      event,
      accepted: false,
      checks,
      duplicateOf: null,
      routed: route,
      ledgerSeq: 5,
      rateLimit: { limit: 300, remaining: 0, resetSeconds: 60, retryAfterSeconds: 1 },
    };
  }
  return {
    event: storedEvent(input),
    accepted: true,
    checks: PASSED,
    duplicateOf: null,
    routed: route,
    ledgerSeq: 2,
    rateLimit: { limit: 300, remaining: 299, resetSeconds: 1, retryAfterSeconds: null },
  };
});

const authenticate = vi.fn<ApiKeyAuthDeps['authenticate']>(
  async (secret) => KEYS[secret] ?? { ok: false, reason: 'invalid' },
);
const recordUse = vi.fn<ApiKeyAuthDeps['recordUse']>(async () => true);

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({
    logger,
    deps: {
      authenticate,
      recordUse,
      publish,
      requestContext: (k) => apiKeyRequestContext(k, 'api'),
    },
  });
  app.addHook('onRoute', () => {});
  for (const route of app.printRoutes({ commonPrefix: false }).split('\n')) void route;
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  mode = 'accept';
  publish.mockClear();
  authenticate.mockClear();
  recordUse.mockClear();
  logLines.length = 0;
});

const send = (
  headers: Record<string, string>,
  payload: unknown = { name: 'guest.checkin.early_request', data: { reservationId: 'AA-24811' } },
) =>
  app.inject({
    method: 'POST',
    url: '/v1/events',
    headers: { 'content-type': 'application/json', ...headers },
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

function problemOf(response: Awaited<ReturnType<typeof send>>) {
  expect(response.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
  return problemDetailsSchema.parse(response.json());
}

describe('POST /v1/events: accepted (202)', () => {
  it('runs the SPEC §8 curl example: event, runs and checks', async () => {
    const response = await send(
      { ...bearer(SECRET), 'idempotency-key': 'AA-24811:early' },
      {
        name: 'guest.checkin.early_request',
        data: {
          reservationId: 'AA-24811',
          guestName: 'Amelia Hart',
          requestedTime: '12:30',
          conversationId: 'conv_1',
        },
      },
    );
    expect(response.statusCode).toBe(202);
    const body = publishEventAcceptedSchema.parse(response.json());
    expect(body.event).toMatchObject({
      id: EVT,
      name: 'guest.checkin.early_request',
      status: 'accepted',
      idempotencyKey: 'AA-24811:early',
      source: { kind: 'api', id: KEY_ID, label: 'API key cdt_8f2akkkk' },
    });
    expect(body.runs).toEqual([]);
    expect(body.checks).toEqual(PASSED);
  });

  it('publishes as the key: its workspace only, an api_key principal and an api source', async () => {
    await send({ ...bearer(SECRET), 'idempotency-key': 'AA-1' });
    expect(publish).toHaveBeenCalledTimes(1);
    const [tenant, input] = publish.mock.calls[0] ?? [];
    expect(tenant).toEqual({
      orgId: ORG,
      workspaceIds: [WS],
      actor: { kind: 'api_key', id: KEY_ID, label: 'API key cdt_8f2akkkk' },
    });
    expect(input).toEqual({
      workspaceId: WS,
      name: 'guest.checkin.early_request',
      data: { reservationId: 'AA-24811' },
      source: { kind: 'api', id: KEY_ID, label: 'API key cdt_8f2akkkk' },
      principal: { kind: 'api_key', keyId: KEY_ID, workspaceId: WS, via: 'api' },
      idempotencyKey: 'AA-1',
    });
  });

  it('defaults data to {} and passes correlation and causation IDs through', async () => {
    const causationId = 'evt_01kbqz3t5ee8j9w0r5w1y2z3a1';
    await send(bearer(SECRET), { name: 'guest.note.added', correlationId: COR, causationId });
    const input = publish.mock.calls[0]?.[1];
    expect(input).toMatchObject({
      name: 'guest.note.added',
      data: {},
      correlationId: COR,
      causationId,
    });
    expect(input).not.toHaveProperty('idempotencyKey');
  });

  it('sends the RateLimit headers of the tighter bucket (SPEC §8, D-131)', async () => {
    const response = await send(bearer(SECRET));
    expect(response.statusCode).toBe(202);
    expect(response.headers).toMatchObject({
      'ratelimit-limit': '300',
      'ratelimit-remaining': '299',
      'ratelimit-reset': '1',
    });
    expect(response.headers['retry-after']).toBeUndefined();
  });

  it('accepts the bearer scheme in any case and records the key use', async () => {
    const response = await send({ authorization: `bearer ${SECRET}` });
    expect(response.statusCode).toBe(202);
    expect(authenticate).toHaveBeenCalledWith(SECRET);
    expect(recordUse).toHaveBeenCalledWith(expect.objectContaining({ id: KEY_ID }));
  });

  it('still answers when recording the key use fails', async () => {
    recordUse.mockRejectedValueOnce(new Error('database unavailable'));
    const response = await send(bearer(SECRET));
    expect(response.statusCode).toBe(202);
    expect(logLines.join('')).toContain('recording API key use failed');
  });
});

describe('POST /v1/events: blocked (422)', () => {
  it('returns problem details with every check and the stored event ID', async () => {
    mode = 'hop';
    const response = await send(bearer(SECRET));
    expect(response.statusCode).toBe(422);
    const body = problemOf(response);
    expect(body).toMatchObject({
      type: 'urn:weir:problem:gateway_blocked',
      title: 'Event blocked',
      status: 422,
      code: 'gateway_blocked',
      detail: 'Hop limit exceeded (9 of 8): possible loop between flows or agents',
      eventId: EVT,
    });
    expect(body.checks?.map((c) => [c.k, c.ok])).toEqual([
      ['Authentication', true],
      ['Schema', true],
      ['Permission', true],
      ['Budget', true],
      ['Rate limit', true],
      ['Hop limit', false],
      ['Agent chain', null],
      ['Idempotency', null],
    ]);
    expect(body).not.toHaveProperty('duplicateOf');
  });

  it('names the original event when the idempotency key was already used (FR-22 #8)', async () => {
    mode = 'duplicate';
    const response = await send({ ...bearer(SECRET), 'idempotency-key': 'AA-24811:early' });
    expect(response.statusCode).toBe(422);
    expect(problemOf(response)).toMatchObject({
      code: 'gateway_blocked',
      detail: `Duplicate: same idempotency key as ${EARLIER} within 60 minutes`,
      eventId: EVT,
      duplicateOf: EARLIER,
      checks: DUPLICATE,
    });
  });

  it('reports input the gateway cannot form into an event as validation_failed', async () => {
    mode = 'invalid';
    const response = await send(bearer(SECRET), {
      name: 'guest.note.added',
      causationId: 'evt_01kbqz3t5ee8j9w0r5w1y2z3a1',
    });
    expect(response.statusCode).toBe(422);
    expect(problemOf(response)).toMatchObject({
      code: 'validation_failed',
      errors: [{ path: 'causationId', message: 'Causation event not found in this workspace' }],
    });
  });
});

describe('POST /v1/events: rate limited (429)', () => {
  it('answers 429 with Retry-After, the RateLimit headers, every check and the event ID', async () => {
    mode = 'rate';
    const response = await send(bearer(SECRET));
    expect(response.statusCode).toBe(429);
    expect(response.headers).toMatchObject({
      'retry-after': '1',
      'ratelimit-limit': '300',
      'ratelimit-remaining': '0',
      'ratelimit-reset': '60',
    });
    const body = problemOf(response);
    expect(body).toMatchObject({
      type: 'urn:weir:problem:rate_limited',
      title: 'Too many requests',
      status: 429,
      code: 'rate_limited',
      detail: 'Rate limit reached for this API key: 300 events per minute',
      eventId: EVT,
      retryAfter: 1,
    });
    expect(body.checks?.map((c) => [c.k, c.ok])).toEqual([
      ['Authentication', true],
      ['Schema', true],
      ['Permission', true],
      ['Budget', true],
      ['Rate limit', false],
      ['Hop limit', null],
      ['Agent chain', null],
      ['Idempotency', null],
    ]);
  });
});

describe('POST /v1/events: authentication (401)', () => {
  const challenge = 'Bearer realm="weir"';
  const invalidToken = 'Bearer realm="weir", error="invalid_token"';

  it('asks for a key when none is sent, without reading the body', async () => {
    const response = await send({}, '{not json');
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe(challenge);
    expect(problemOf(response)).toMatchObject({
      type: 'urn:weir:problem:unauthorized',
      title: 'Unauthorized',
      status: 401,
      code: 'unauthorized',
      detail: 'Send an API key in the Authorization header as Bearer followed by the key.',
    });
    expect(authenticate).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['another scheme', `Basic ${Buffer.from('user:pass').toString('base64')}`],
    ['no token', 'Bearer'],
    ['two tokens', `Bearer ${SECRET} ${SECRET}`],
    ['a blank header', '   '],
  ])('refuses %s', async (_label, authorization) => {
    const response = await send({ authorization });
    expect(response.statusCode).toBe(401);
    expect(authenticate).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('treats another scheme as a missing bearer key', async () => {
    const response = await send({ authorization: 'Basic abc' });
    expect(response.headers['www-authenticate']).toBe(challenge);
    expect(problemOf(response).detail).toBe(
      'Send an API key in the Authorization header as Bearer followed by the key.',
    );
  });

  it.each([
    [
      'an unknown or wrong key',
      `cdt_zzzz${'q'.repeat(36)}`,
      'The API key is not valid. Check that you copied the whole key.',
    ],
    [
      'a malformed key',
      'not-a-key',
      'The API key is not valid. Check that you copied the whole key.',
    ],
    [
      'a revoked key',
      REVOKED,
      'This API key has been revoked. Create a new key in Developers > API keys.',
    ],
    [
      'an expired key',
      EXPIRED,
      'This API key has expired. Create a new key in Developers > API keys.',
    ],
  ])('refuses %s', async (_label, secret, detail) => {
    const response = await send(bearer(secret));
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe(invalidToken);
    expect(problemOf(response)).toMatchObject({ code: 'unauthorized', detail });
    expect(publish).not.toHaveBeenCalled();
    expect(recordUse).not.toHaveBeenCalled();
  });

  it('never echoes or logs the secret', async () => {
    const response = await send(bearer(REVOKED));
    expect(response.body).not.toContain(REVOKED);
    expect(logLines.join('')).not.toContain(REVOKED);
    const accepted = await send(bearer(SECRET));
    expect(accepted.body).not.toContain(SECRET);
    expect(logLines.join('')).not.toContain(SECRET);
  });
});

describe('POST /v1/events: scope (403)', () => {
  it('refuses a key without events:write and stores nothing', async () => {
    const response = await send(bearer(READ_ONLY));
    expect(response.statusCode).toBe(403);
    expect(response.headers['www-authenticate']).toBeUndefined();
    expect(problemOf(response)).toMatchObject({
      type: 'urn:weir:problem:forbidden',
      code: 'forbidden',
      status: 403,
      detail: 'This API key does not have the events:write scope.',
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it('checks the scope before validating the body', async () => {
    const response = await send(bearer(READ_ONLY), { nope: true });
    expect(response.statusCode).toBe(403);
  });
});

describe('POST /v1/events: request validation (400, 415)', () => {
  it.each([
    ['a bad event name', { name: 'Guest Checkin' }, 'body.name'],
    ['a missing name', { data: {} }, 'body.name'],
    ['data that is not an object', { name: 'a.b', data: [1] }, 'body.data'],
    ['an unknown field', { name: 'a.b', payload: {} }, 'body'],
    ['a foreign correlation ID', { name: 'a.b', correlationId: EVT }, 'body.correlationId'],
  ])('refuses %s', async (_label, payload, path) => {
    const response = await send(bearer(SECRET), payload);
    expect(response.statusCode).toBe(400);
    const body = problemOf(response);
    expect(body.code).toBe('invalid_request');
    expect(body.errors?.map((e) => e.path)).toContain(path);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['a derived-key prefix', 'drv:webhook:abc'],
    ['non-ASCII characters', 'café'],
    ['more than 255 characters', 'x'.repeat(256)],
  ])('refuses an Idempotency-Key with %s', async (_label, key) => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { ...bearer(SECRET), 'content-type': 'application/json', 'idempotency-key': key },
      payload: JSON.stringify({ name: 'a.b' }),
    });
    expect(response.statusCode).toBe(400);
    expect(problemOf(response).errors?.[0]?.path).toBe('headers.idempotency-key');
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses malformed JSON and other content types', async () => {
    const malformed = await send(bearer(SECRET), '{"name": ');
    expect(malformed.statusCode).toBe(400);
    expect(problemOf(malformed).code).toBe('invalid_json');
    const text = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { ...bearer(SECRET), 'content-type': 'text/plain' },
      payload: 'name=a.b',
    });
    expect(text.statusCode).toBe(415);
    expect(problemOf(text)).toMatchObject({
      code: 'unsupported_media_type',
      detail: 'Send the body as application/json.',
    });
    const missing = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: bearer(SECRET),
    });
    expect(missing.statusCode).toBe(415);
    expect(publish).not.toHaveBeenCalled();
  });

  it('renders the 415 through the error handler exactly once, with no second reply', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/events',
      headers: { ...bearer(SECRET), 'content-type': 'text/plain' },
      payload: 'name=a.b',
    });
    expect(response.statusCode).toBe(415);
    expect(problemOf(response).code).toBe('unsupported_media_type');
    const rejected = logLines.filter((line) => line.includes('"msg":"request rejected"'));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toContain('"statusCode":415');
    expect(logLines.filter((line) => /already sent|FST_ERR_REP_ALREADY_SENT/i.test(line))).toEqual(
      [],
    );
    expect(logLines.filter((line) => /"level":(50|"error")/.test(line))).toEqual([]);
  });

  it('the content-type hook throws a 415 http error and never sends on the reply', async () => {
    // A reply that fails on any use: the hook must leave sending to the error handler.
    const reply = new Proxy(
      {},
      {
        get: () => {
          throw new Error('The hook used the reply.');
        },
      },
    );
    const hook = requireJsonBody(app.httpErrors) as (
      request: FastifyRequest,
      reply: unknown,
    ) => Promise<void>;
    const request = (contentType?: string) =>
      ({ headers: contentType ? { 'content-type': contentType } : {} }) as FastifyRequest;
    await expect(hook(request('text/plain'), reply)).rejects.toMatchObject({
      statusCode: 415,
      expose: true,
      message: 'Send the body as application/json.',
    });
    await expect(hook(request(), reply)).rejects.toMatchObject({ statusCode: 415 });
    await expect(hook(request('application/json; charset=utf-8'), reply)).resolves.toBeUndefined();
  });

  it('answers 404 for other methods on the path', async () => {
    // GET /v1/events lists events (D-342); DELETE has no route.
    const response = await app.inject({
      method: 'DELETE',
      url: '/v1/events',
      headers: bearer(SECRET),
    });
    expect(response.statusCode).toBe(404);
    expect(authenticate).not.toHaveBeenCalled();
  });
});

describe('POST /v1/events: route schema (D-87)', () => {
  it('converts to OpenAPI JSON Schema with operation, security and every response', () => {
    const { schema } = jsonSchemaTransform({
      schema: publishEventSchema,
      url: '/v1/events',
      openapiObject: { openapi: '3.1.0' },
    } as never) as unknown as {
      schema: Record<string, unknown> & { response: Record<string, unknown> };
    };
    expect(schema).toMatchObject({
      operationId: 'publishEvent',
      tags: ['Events'],
      security: [{ bearerAuth: [] }],
    });
    expect(Object.keys(schema.response).sort()).toEqual([
      '202',
      '400',
      '401',
      '403',
      '415',
      '422',
      '429',
    ]);
    expect(schema.body).toMatchObject({
      type: 'object',
      required: ['name'],
      additionalProperties: false,
    });
    expect(JSON.stringify(schema.response['422'])).toContain('duplicateOf');
  });
});
