// Contract tests for plain signed webhooks (SPEC §8 `POST /v1/hooks/{workspace}/{endpoint}`,
// FR-113, SEC-08, D-06, D-165) with Fastify inject: the `Weir-Signature` HMAC over the exact
// bytes, the five-minute tolerance on both sides, replay of the same signed request (200 with the
// first event, published once), a re-signed resend (gateway duplicate), blocked events, bodies that
// are not JSON objects, and that bodies never reach the log. The real signature verifier runs; the
// replay guard is a fake with core's contract (core webhooks.int.test.ts covers the real one).

import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import {
  signWebhookBody,
  verifyWebhookSignature,
  type WebhookAuthResult,
  type WebhookCredential,
  type WebhookDeliveryResult,
} from '@weir/core';
import type { PublishResult } from '@weir/gateway';
import {
  type EventCheck,
  PROBLEM_CONTENT_TYPE,
  ValidationFailed,
  type WeirEvent,
} from '@weir/schemas';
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

const ORG = 'org_01kbqz3t5ee8j9w0r5w1y2z3a4';
const WS = 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4';
const WHK = 'whk_01kbqz3t5ee8j9w0r5w1y2z3b4';
const SECRET = 'whsec_plain-test-secret';
const NOW = new Date('2026-12-06T10:00:00.000Z');
const T = Math.floor(NOW.getTime() / 1000);
const URL = `/v1/hooks/${WS}/pms-bookings`;

const webhook: WebhookCredential = {
  id: WHK as WebhookCredential['id'],
  orgId: ORG as WebhookCredential['orgId'],
  workspaceId: WS as WebhookCredential['workspaceId'],
  eventName: 'pms.booking.created',
  channel: null,
  secretEnc: 'sealed',
  status: 'active',
};

const authenticateHook = vi.fn(
  async (input: {
    workspaceId: string;
    slug: string;
    header: string | undefined;
    rawBody: Uint8Array;
    now: Date;
  }): Promise<WebhookAuthResult> => {
    if (input.workspaceId !== WS || input.slug !== 'pms-bookings') return { kind: 'not_found' };
    const verdict = verifyWebhookSignature({
      secret: SECRET,
      header: input.header,
      body: input.rawBody,
      now: input.now,
    });
    return verdict.ok
      ? { kind: 'ok', webhook, signedAt: verdict.timestamp }
      : { kind: 'unauthorized', reason: verdict.reason, webhookId: webhook.id };
  },
);

let published = 0;
let blocked = false;
const seenRequests = new Map<string, string>();
const seenBodies = new Map<string, string>();

function result(eventId: string, patch: Partial<PublishResult> = {}): PublishResult {
  return {
    event: { id: eventId, status: 'accepted', reason: null } as unknown as WeirEvent,
    accepted: true,
    checks: [{ k: 'Authentication', ok: true, d: 'Signed webhook, HMAC verified' }],
    duplicateOf: null,
    routed: { runIds: [], turnIds: [], resumedRunIds: [] },
    ledgerSeq: 1,
    ...patch,
  };
}

/** Core's contract: the same signed request is `replayed`; the same body re-signed is a duplicate. */
const receiveWebhook = vi.fn(
  async (
    _webhook: WebhookCredential,
    raw: Uint8Array,
    signedAt: number,
  ): Promise<WebhookDeliveryResult> => {
    const text = new TextDecoder().decode(raw);
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ValidationFailed('The body must be a JSON object.', [
        { path: 'body', message: 'The body must be a JSON object.' },
      ]);
    }
    const digest = createHash('sha256').update(`${signedAt}.`).update(raw).digest('hex');
    const seen = seenRequests.get(digest);
    if (seen) return { kind: 'replayed', eventId: seen as never };
    published += 1;
    const eventId = `evt_01kbqz3t5ee8j9w0r5w1y2z${String(published).padStart(3, '0')}`;
    seenRequests.set(digest, eventId);
    if (blocked) {
      const checks: EventCheck[] = [{ k: 'Schema', ok: false, d: 'reservationId is required' }];
      return {
        kind: 'published',
        result: result(eventId, {
          accepted: false,
          checks,
          event: {
            id: eventId,
            status: 'blocked',
            reason: 'Schema check failed: reservationId is required',
          } as unknown as WeirEvent,
        }),
      };
    }
    const original = seenBodies.get(text);
    if (original) {
      return {
        kind: 'published',
        result: result(eventId, { accepted: false, duplicateOf: original as never }),
      };
    }
    seenBodies.set(text, eventId);
    return { kind: 'published', result: result(eventId) };
  },
);

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({
    logger,
    clock: { now: () => NOW } as never,
    deps: { authenticateHook, receiveWebhook },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  published = 0;
  blocked = false;
  seenRequests.clear();
  seenBodies.clear();
  receiveWebhook.mockClear();
  logLines.length = 0;
});

const BODY = JSON.stringify({ reservationId: 'AA-25901', guestName: 'Amelia Hart' });

const deliver = (opts: { payload?: string; signature?: string | null; url?: string } = {}) => {
  const payload = opts.payload ?? BODY;
  const signature =
    opts.signature === undefined ? signWebhookBody(SECRET, payload, T) : opts.signature;
  return app.inject({
    method: 'POST',
    url: opts.url ?? URL,
    headers: {
      'content-type': 'application/json',
      ...(signature === null ? {} : { 'weir-signature': signature }),
    },
    payload,
  });
};

const unauthorised = async (res: Awaited<ReturnType<typeof deliver>>) => {
  expect(res.statusCode).toBe(401);
  expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
  expect(res.json().detail).toBe('The signature is missing, expired or does not match.');
  expect(receiveWebhook).not.toHaveBeenCalled();
};

describe('plain webhooks: signature (FR-113)', () => {
  it('publishes a correctly signed body with 202 and the event ID', async () => {
    const res = await deliver();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ eventId: 'evt_01kbqz3t5ee8j9w0r5w1y2z001' });
    const [, raw, signedAt] = receiveWebhook.mock.calls[0] ?? [];
    expect(new TextDecoder().decode(raw)).toBe(BODY);
    expect(signedAt).toBe(T);
    expect(logLines.join('')).not.toContain('Amelia');
    expect(logLines.join('')).not.toContain('AA-25901');
  });

  it('refuses a missing, malformed or wrong signature with 401 and stores nothing', async () => {
    await unauthorised(await deliver({ signature: null }));
    await unauthorised(await deliver({ signature: 'v1=abc' }));
    await unauthorised(await deliver({ signature: signWebhookBody('whsec_other', BODY, T) }));
    // The signature covers the exact bytes: re-serialised JSON does not match.
    await unauthorised(
      await deliver({
        payload: JSON.stringify(JSON.parse(BODY), null, 2),
        signature: signWebhookBody(SECRET, BODY, T),
      }),
    );
    // Signed with another timestamp than the one it claims.
    const forged = signWebhookBody(SECRET, BODY, T).replace(`t=${T}`, `t=${T - 1}`);
    await unauthorised(await deliver({ signature: forged }));
  });

  it('accepts several v1 values while a sender rotates', async () => {
    const old = signWebhookBody('whsec_old', BODY, T).split(',')[1];
    const res = await deliver({ signature: `${signWebhookBody(SECRET, BODY, T)},${old}` });
    expect(res.statusCode).toBe(202);
  });

  it('answers 404 for an unknown endpoint without checking anything else', async () => {
    const res = await deliver({ url: `/v1/hooks/${WS}/unknown-hook` });
    expect(res.statusCode).toBe(404);
    expect(res.json().detail).toBe('No webhook at this address.');
  });

  it('does not serve replies for a plain webhook', async () => {
    const res = await deliver({ url: `${URL}/replies`, payload: '{"conversationId":"x"}' });
    expect(res.statusCode).toBe(404);
  });
});

describe('plain webhooks: tolerance (5 minutes either side)', () => {
  it('accepts timestamps up to 300 s old or ahead', async () => {
    expect((await deliver({ signature: signWebhookBody(SECRET, BODY, T - 300) })).statusCode).toBe(
      202,
    );
    const ahead = JSON.stringify({ reservationId: 'AA-2' });
    expect(
      (await deliver({ payload: ahead, signature: signWebhookBody(SECRET, ahead, T + 300) }))
        .statusCode,
    ).toBe(202);
  });

  it('refuses timestamps more than 300 s old or ahead', async () => {
    await unauthorised(await deliver({ signature: signWebhookBody(SECRET, BODY, T - 301) }));
    await unauthorised(await deliver({ signature: signWebhookBody(SECRET, BODY, T + 301) }));
  });
});

describe('plain webhooks: replay', () => {
  it('answers the same signed request with 200 and the first event, publishing it once', async () => {
    const signature = signWebhookBody(SECRET, BODY, T - 30);
    const first = await deliver({ signature });
    const replay = await deliver({ signature });
    expect(first.statusCode).toBe(202);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ eventId: first.json().eventId, duplicate: true });
    expect(published).toBe(1);
  });

  it('answers a re-signed resend of the same body with 200 and the original event', async () => {
    const first = await deliver({ signature: signWebhookBody(SECRET, BODY, T - 60) });
    const resent = await deliver({ signature: signWebhookBody(SECRET, BODY, T) });
    expect(resent.statusCode).toBe(200);
    expect(resent.json()).toEqual({ eventId: first.json().eventId, duplicate: true });
  });

  it('cannot replay a captured request once it is outside the tolerance', async () => {
    await unauthorised(await deliver({ signature: signWebhookBody(SECRET, BODY, T - 600) }));
  });
});

describe('plain webhooks: bodies and gateway blocks', () => {
  it('answers 422 with the checks when the gateway blocks the event', async () => {
    blocked = true;
    const res = await deliver();
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toBe('Schema check failed: reservationId is required');
    expect(res.json().checks).toEqual([{ k: 'Schema', ok: false, d: 'reservationId is required' }]);
  });

  it('answers 422 for a body that is not a JSON object', async () => {
    const array = '[1,2]';
    const res = await deliver({ payload: array, signature: signWebhookBody(SECRET, array, T) });
    expect(res.statusCode).toBe(422);
    expect(res.json().detail).toBe('The body must be a JSON object.');
  });

  it('answers 400 invalid_json for malformed JSON, like every other route', async () => {
    const broken = '{not json';
    const res = await deliver({ payload: broken, signature: signWebhookBody(SECRET, broken, T) });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'invalid_json',
      detail: 'The request body is not valid JSON.',
    });
  });
});
