// Contract tests for the Stripe webhook endpoint (D-350) with Fastify inject and a fake core: the
// raw bytes and the signature reach core, and 404/401/400/429/200 map from core's answers.
// Nothing from the body reaches the log.

import { Writable } from 'node:stream';
import type { StripeWebhookInput, StripeWebhookResult } from '@weir/core';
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

const STC = 'stc_01kbqz3t5ee8j9w0r5w1y2z3a4';
const NOW = new Date('2026-12-13T10:00:00.000Z');
const BODY = JSON.stringify({
  id: 'evt_1',
  object: 'event',
  type: 'checkout.session.completed',
  data: { object: { id: 'cs_1', customer_details: { email: 'guest@example.com' } } },
});

let answer: StripeWebhookResult = { kind: 'accepted', eventId: 'evt_weir', duplicate: false };
const receiveStripe = vi.fn(
  async (_input: Omit<StripeWebhookInput, 'vault'>): Promise<StripeWebhookResult> => answer,
);

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({
    logger,
    clock: { now: () => NOW } as never,
    publicUrl: 'https://api.weir.example',
    deps: { receiveStripe },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  answer = { kind: 'accepted', eventId: 'evt_weir', duplicate: false };
  receiveStripe.mockClear();
  logLines.length = 0;
});

const call = (headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: `/v1/hooks/stripe/${STC}`,
    headers: {
      host: 'hooks.weir.example',
      'content-type': 'application/json; charset=utf-8',
      'stripe-signature': `t=1765620000,v1=${'a'.repeat(64)}`,
      ...headers,
    },
    payload: BODY,
  });

describe('POST /v1/hooks/stripe/{connectionId} (D-350)', () => {
  it('hands core the exact bytes, the signature and the time', async () => {
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'accepted', eventId: 'evt_weir' });
    const input = receiveStripe.mock.calls[0]?.[0];
    expect(input?.connectionId).toBe(STC);
    expect(Buffer.from(input?.rawBody ?? new Uint8Array()).toString('utf8')).toBe(BODY);
    expect(input?.signature).toBe(`t=1765620000,v1=${'a'.repeat(64)}`);
    expect(input?.now).toEqual(NOW);
  });

  it('answers 200 for duplicates, ignored and refused events so Stripe does not retry', async () => {
    answer = { kind: 'accepted', eventId: 'evt_first', duplicate: true };
    expect((await call()).json()).toEqual({ status: 'duplicate', eventId: 'evt_first' });
    answer = { kind: 'ignored', reason: 'paused' };
    expect((await call()).json()).toEqual({ status: 'ignored', eventId: null });
    answer = { kind: 'refused', eventId: 'evt_blocked' };
    const refused = await call();
    expect(refused.statusCode).toBe(200);
    expect(refused.json()).toEqual({ status: 'refused', eventId: 'evt_blocked' });
  });

  it('answers 404 for an unknown connection and 400 for a body that is not an event', async () => {
    answer = { kind: 'not_found' };
    expect((await call()).statusCode).toBe(404);
    answer = { kind: 'invalid' };
    expect((await call()).statusCode).toBe(400);
  });

  it('answers 401 for a refused signature and logs only the connection and reason', async () => {
    answer = { kind: 'unauthorized', reason: 'expired' };
    const res = await call();
    expect(res.statusCode).toBe(401);
    const log = logLines.join('\n');
    expect(log).toContain('stripe webhook signature refused');
    expect(log).toContain(STC);
    expect(log).not.toContain('guest@example.com');
    expect(log).not.toContain('a'.repeat(64));
  });

  it('answers 429 with Retry-After for the workspace rate limit, so Stripe retries', async () => {
    answer = { kind: 'rate_limited', retryAfterSeconds: 30 };
    const res = await call();
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
  });

  it('refuses bodies over the limit before core sees them', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/hooks/stripe/${STC}`,
      headers: { 'content-type': 'application/json' },
      payload: `"${'x'.repeat(600 * 1024)}"`,
    });
    expect(res.statusCode).toBe(413);
    expect(receiveStripe).not.toHaveBeenCalled();
  });
});
