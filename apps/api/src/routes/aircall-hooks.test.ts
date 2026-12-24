// Contract tests for the Aircall webhook endpoint (D-351) with Fastify inject and a fake core: raw
// bytes reach core, and 404/401/400/429/200 map from core's answers. Neither the token nor anything
// else from the body reaches the log.

import { Writable } from 'node:stream';
import type { AircallWebhookInput, AircallWebhookResult } from '@weir/core';
import { createLogger } from '@weir/telemetry';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../server';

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

const ACN = 'acn_01kbqz3t5ee8j9w0r5w1y2z3a4';
const NOW = new Date('2026-12-13T10:00:00.000Z');
const BODY = JSON.stringify({
  resource: 'call',
  event: 'call.ended',
  timestamp: 1765620130,
  token: 'secret-webhook-token',
  data: { id: 812, direction: 'inbound', raw_digits: '+44 20 7946 0000' },
});

let answer: AircallWebhookResult = {
  kind: 'ok',
  event: 'aircall.call.missed',
  eventId: 'evt_01kbqz3t5ee8j9w0r5w1y2z3a4',
  duplicate: false,
};
const receiveAircall = vi.fn(
  async (_input: Omit<AircallWebhookInput, 'vault'>): Promise<AircallWebhookResult> => answer,
);

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({
    logger,
    clock: { now: () => NOW } as never,
    publicUrl: 'https://api.weir.example',
    deps: { receiveAircall },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  answer = {
    kind: 'ok',
    event: 'aircall.call.missed',
    eventId: 'evt_01kbqz3t5ee8j9w0r5w1y2z3a4',
    duplicate: false,
  };
  receiveAircall.mockClear();
  logLines.length = 0;
});

const call = (payload = BODY) =>
  app.inject({
    method: 'POST',
    url: `/v1/hooks/aircall/${ACN}`,
    headers: {
      host: 'hooks.weir.example',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
    },
    payload,
  });

describe('POST /v1/hooks/aircall/{connectionId} (D-351)', () => {
  it('hands core the exact bytes and answers 200 with the event', async () => {
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ event: 'aircall.call.missed', duplicate: false });
    const input = receiveAircall.mock.calls[0]?.[0];
    expect(input?.connectionId).toBe(ACN);
    expect(Buffer.from(input?.rawBody ?? new Uint8Array()).toString('utf8')).toBe(BODY);
    expect(input?.now).toEqual(NOW);
  });

  it('answers 200 for a call that publishes nothing, so Aircall does not retry', async () => {
    answer = { kind: 'ok', event: null, eventId: null, duplicate: false };
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ event: null, duplicate: false });
  });

  it('answers 404 for an unknown connection', async () => {
    answer = { kind: 'not_found' };
    expect((await call()).statusCode).toBe(404);
  });

  it('answers 401 for a refused token and logs only the connection and reason', async () => {
    answer = { kind: 'unauthorized', reason: 'mismatch' };
    const res = await call();
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    const log = logLines.join('\n');
    expect(log).toContain(ACN);
    expect(log).toContain('mismatch');
    expect(log).not.toContain('secret-webhook-token');
    expect(log).not.toContain('7946');
  });

  it('answers 400 for a body core cannot read, and 429 for the rate limit', async () => {
    answer = { kind: 'invalid' };
    expect((await call()).statusCode).toBe(400);
    answer = { kind: 'rate_limited' };
    const limited = await call();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
  });

  it('refuses a body over the limit before core sees it', async () => {
    const res = await call(JSON.stringify({ token: 'x', data: 'a'.repeat(300 * 1024) }));
    expect(res.statusCode).toBe(413);
    expect(receiveAircall).not.toHaveBeenCalled();
  });
});
