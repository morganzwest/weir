// Contract tests for GET /health and the problem details error handler (Fastify inject).

import { type AddressInfo, connect } from 'node:net';
import { Writable } from 'node:stream';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace';
import {
  Conflict,
  Forbidden,
  GatewayBlocked,
  NotFound,
  PROBLEM_CONTENT_TYPE,
  ProviderError,
  problemDetailsSchema,
  SandboxError,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger, initTelemetry } from '@weir/telemetry';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildServer } from './server';

const exporter = new InMemorySpanExporter();
const telemetry = initTelemetry('weir-api-test', {
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
  metricReaders: [],
});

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

const PROBLEM_ROUTES = {
  'not-found': () => new NotFound('Run run_01 was not found in this workspace.'),
  forbidden: () => new Forbidden('Your role cannot publish flows. Ask an admin.'),
  conflict: () => new Conflict('A contract with this name already exists.'),
  'validation-failed': () =>
    new ValidationFailed('The payload does not match the contract.', [
      { path: 'data.room', message: 'Expected a string' },
    ]),
  'gateway-blocked': () =>
    new GatewayBlocked('The hop limit of 8 was reached.', [
      { k: 'auth', ok: true, d: 'API key accepted' },
      { k: 'hop', ok: false, d: 'Hop 9 exceeds the limit of 8' },
      { k: 'idempotency', ok: null, d: 'Skipped' },
    ]),
  provider: () =>
    new ProviderError('Anthropic did not respond. Try again.', {
      cause: new Error('connect ECONNREFUSED 10.1.2.3:443'),
    }),
  sandbox: () => new SandboxError('The code step ran out of time after 5 s.'),
} as const;

let app: FastifyInstance;

beforeAll(async () => {
  const server = await buildServer({ logger });
  for (const [name, makeError] of Object.entries(PROBLEM_ROUTES)) {
    server.get(`/test/${name}`, async () => {
      throw makeError();
    });
  }
  server.get('/test/crash', async () => {
    throw new Error('db password=hunter2 rejected');
  });
  server.get('/test/http-error', async (_request, reply) => {
    throw reply.tooManyRequests('Slow down: 600 events per minute.');
  });
  server.get('/test/http-error-5xx', async (_request, reply) => {
    throw reply.serviceUnavailable('pool exhausted on db-replica-2');
  });
  server.get('/test/http-error-hidden', async () => {
    throw server.httpErrors.createError(404, 'tenant t_secret has no row 42', { expose: false });
  });
  server.get('/test/upstream-status', async () => {
    // What an HTTP client or driver throws: a status that belongs to someone else's request.
    throw Object.assign(new Error('GET https://internal.example/v2/keys?token=abc failed'), {
      statusCode: 404,
    });
  });
  server.get('/test/upstream-status-field', async () => {
    throw Object.assign(new Error('upstream said 401 for user guest@example.com'), {
      status: 401,
      code: 'ERR_UPSTREAM',
    });
  });
  server.get('/test/json-syntax', async () => {
    JSON.parse('{"secret": "hunter2"');
  });
  server.withTypeProvider<ZodTypeProvider>().post(
    '/test/validate',
    {
      schema: {
        body: z.object({ name: z.string().min(2), guest: z.object({ room: z.string() }) }),
        querystring: z.object({ limit: z.coerce.number().int().max(100).optional() }),
      },
    },
    async () => ({ ok: true }),
  );
  app = server;
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await telemetry.shutdown();
});

beforeEach(async () => {
  // Let the previous request finish its onResponse hook before clearing its span.
  await new Promise((resolve) => setTimeout(resolve, 20));
  exporter.reset();
  logLines.length = 0;
});

const json = (body: string): unknown => JSON.parse(body);

type FinishedSpan = ReturnType<typeof exporter.getFinishedSpans>[number];

/**
 * The request span ends in onResponse, which can run just after inject() resolves. Found by what
 * identifies it, not by count: on a slow runner the previous test's span can still land after
 * the reset.
 */
async function finishedSpan(match: (span: FinishedSpan) => boolean) {
  let found: FinishedSpan | undefined;
  await vi.waitFor(() => {
    found = exporter.getFinishedSpans().find(match);
    expect(found).toBeDefined();
  });
  return found;
}

describe('GET /health', () => {
  it('returns 200 with the service status', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(json(response.body)).toEqual({ status: 'ok', service: 'api' });
  });

  it('records a SERVER span named after the route, continuing the caller trace', async () => {
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    await app.inject({
      method: 'GET',
      url: '/health?probe=1',
      headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    });
    const span = await finishedSpan((s) => s.spanContext().traceId === traceId);
    expect(span?.name).toBe('GET /health');
    expect(span?.spanContext().traceId).toBe(traceId);
    expect(span?.attributes).toMatchObject({
      'http.request.method': 'GET',
      'http.route': '/health',
      'http.response.status_code': 200,
    });
    expect(JSON.stringify(span?.attributes)).not.toContain('probe');
  });
});

describe('request timeout', () => {
  const REQUEST_TIMEOUT_MS = 200;
  let server: FastifyInstance;

  beforeAll(async () => {
    server = await buildServer({ logger, requestTimeoutMs: REQUEST_TIMEOUT_MS });
    server.post('/test/body', async () => ({ ok: true }));
    server.get('/test/slow-answer', async () => {
      await new Promise((resolve) => setTimeout(resolve, REQUEST_TIMEOUT_MS * 4));
      return { ok: true };
    });
    await server.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await server.close();
  });

  /** Sends `text` and resolves with everything received once the server closes the connection. */
  const exchange = (text: string) =>
    new Promise<string>((resolve, reject) => {
      const { port } = server.server.address() as AddressInfo;
      let received = '';
      const socket = connect(port, '127.0.0.1', () => socket.write(text));
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        received += chunk;
      });
      socket.on('error', reject);
      socket.on('close', () => resolve(received));
    });

  it('gives a client 30 seconds to send a request', () => {
    expect(app.server.requestTimeout).toBe(30_000);
    expect(app.server.headersTimeout).toBe(30_000);
  });

  it('closes the connection when the body does not arrive in time', async () => {
    const received = await exchange(
      'POST /test/body HTTP/1.1\r\nHost: api.weir.test\r\nContent-Type: application/json\r\n' +
        'Transfer-Encoding: chunked\r\n\r\n1\r\n{\r\n',
    );
    expect(received).toMatch(/^HTTP\/1\.1 408 /);
  });

  it('lets an answer take longer than that', async () => {
    const received = await exchange(
      'GET /test/slow-answer HTTP/1.1\r\nHost: api.weir.test\r\nConnection: close\r\n\r\n',
    );
    expect(received).toMatch(/^HTTP\/1\.1 200 /);
    expect(received).toContain('{"ok":true}');
  });
});

describe('problem details error handler', () => {
  it.each([
    ['not-found', 404, 'not_found', 'Not found'],
    ['forbidden', 403, 'forbidden', 'Forbidden'],
    ['conflict', 409, 'conflict', 'Conflict'],
    ['validation-failed', 422, 'validation_failed', 'Validation failed'],
    ['gateway-blocked', 422, 'gateway_blocked', 'Event blocked'],
    ['provider', 502, 'provider_error', 'Model provider error'],
    ['sandbox', 500, 'sandbox_error', 'Code step failed'],
  ] as const)('maps a thrown %s error to %i %s', async (route, status, code, title) => {
    const response = await app.inject({ method: 'GET', url: `/test/${route}` });
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toBe(`${PROBLEM_CONTENT_TYPE}; charset=utf-8`);
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body).toMatchObject({
      type: `urn:weir:problem:${code}`,
      title,
      status,
      code,
      detail: PROBLEM_ROUTES[route]().detail,
    });
    expect(body.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('includes gateway checks and field issues as extension members', async () => {
    const blocked = json((await app.inject({ method: 'GET', url: '/test/gateway-blocked' })).body);
    expect(blocked).toHaveProperty('checks', PROBLEM_ROUTES['gateway-blocked']().checks);
    const invalid = json(
      (await app.inject({ method: 'GET', url: '/test/validation-failed' })).body,
    );
    expect(invalid).toHaveProperty('errors', [{ path: 'data.room', message: 'Expected a string' }]);
  });

  it('never sends the cause of a domain error to the client', async () => {
    const response = await app.inject({ method: 'GET', url: '/test/provider' });
    expect(response.body).not.toContain('ECONNREFUSED');
  });

  it('hides unexpected errors behind a generic 500 and logs them', async () => {
    const response = await app.inject({ method: 'GET', url: '/test/crash' });
    expect(response.statusCode).toBe(500);
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body).toMatchObject({ code: 'internal_error', title: 'Internal server error' });
    expect(response.body).not.toContain('hunter2');
    const errorLine = logLines.find((line) => line.includes('"request failed"'));
    expect(errorLine).toBeDefined();
    const span = await finishedSpan((s) => s.attributes['http.route'] === '/test/crash');
    expect(span?.status.code).toBe(2); // SpanStatusCode.ERROR
    expect(span?.attributes['http.response.status_code']).toBe(500);
  });

  it('maps request validation failures to 400 invalid_request with field paths', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate?limit=500',
      payload: { name: 'A', guest: {} },
    });
    expect(response.statusCode).toBe(400);
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body.code).toBe('invalid_request');
    expect(body.type).toBe('urn:weir:problem:invalid_request');
    expect(body.errors?.map((e) => e.path)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^querystring\.limit$|^body\./)]),
    );
  });

  it('reports every invalid body field', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      payload: { name: 'A', guest: {} },
    });
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body.errors?.map((e) => e.path).sort()).toEqual(['body.guest.room', 'body.name']);
  });

  it('does not echo a malformed JSON body back', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      headers: { 'content-type': 'application/json' },
      payload: '{"email": "guest@example.com",',
    });
    expect(response.statusCode).toBe(400);
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body.code).toBe('invalid_json');
    expect(response.body).not.toContain('guest@example.com');
  });

  it('keeps the status of @fastify/sensible HTTP errors', async () => {
    const response = await app.inject({ method: 'GET', url: '/test/http-error' });
    expect(response.statusCode).toBe(429);
    expect(problemDetailsSchema.parse(json(response.body))).toMatchObject({
      code: 'too_many_requests',
      title: 'Too many requests',
      detail: 'Slow down: 600 events per minute.',
    });
  });

  it.each([
    ['http-error-5xx', 'pool exhausted'],
    ['http-error-hidden', 't_secret'],
    ['upstream-status', 'token=abc'],
    ['upstream-status-field', 'guest@example.com'],
    ['json-syntax', 'hunter2'],
  ])('maps %s to a generic 500 without its message', async (route, secret) => {
    const response = await app.inject({ method: 'GET', url: `/test/${route}` });
    expect(response.statusCode).toBe(500);
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body).toMatchObject({ code: 'internal_error', title: 'Internal server error' });
    expect(response.body).not.toContain(secret);
  });

  it('rejects an empty JSON body with 400 and a generic detail', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(response.statusCode).toBe(400);
    expect(problemDetailsSchema.parse(json(response.body))).toMatchObject({
      code: 'bad_request',
      detail: 'The request is not valid. Check the body and headers and try again.',
    });
  });

  it('answers unknown routes with a 404 problem', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/nothing-here?email=a@b.c' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toBe(`${PROBLEM_CONTENT_TYPE}; charset=utf-8`);
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body).toMatchObject({ code: 'not_found', title: 'Not found', status: 404 });
    expect(response.body).not.toContain('a@b.c');
  });

  it('answers unsupported media types with 415', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/test/validate',
      headers: { 'content-type': 'text/csv' },
      payload: 'a,b',
    });
    expect(response.statusCode).toBe(415);
    const body = problemDetailsSchema.parse(json(response.body));
    expect(body.code).toBe('unsupported_media_type');
    // Fastify's own message quotes the request's content type; the detail is generic.
    expect(body.detail).toBe(
      'This endpoint does not accept that content type. Send application/json.',
    );
    expect(response.body).not.toContain('text/csv');
  });
});
