// Contract tests for the signed web chat endpoints (SPEC §8, FR-113, SEC-08, D-124) with Fastify
// inject and fake collaborators: raw-body signatures, 404/401/415/413/400/409/422/202/200, the
// replies poll and that guest words never reach the log.

import { Writable } from 'node:stream';
import {
  type ReceivedGuestMessage,
  signWebhookBody,
  verifyWebhookSignature,
  type WebhookAuthResult,
  type WebhookCredential,
} from '@weir/core';
import type { PublishResult } from '@weir/gateway';
import {
  Conflict,
  type EventCheck,
  HOOK_BODY_MAX_BYTES,
  NotFound,
  PROBLEM_CONTENT_TYPE,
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
const WHK = 'whk_01kbqz3t5ee8j9w0r5w1y2z3a4';
const EVT = 'evt_01kbqz3t5ee8j9w0r5w1y2z3a5';
const EARLIER = 'evt_01kbqz3t5ee8j9w0r5w1y2z3a0';
const SECRET = 'whsec_test-secret';
const NOW = new Date('2026-12-05T10:00:00.000Z');
const T = Math.floor(NOW.getTime() / 1000);

const webhook: WebhookCredential = {
  id: WHK as WebhookCredential['id'],
  orgId: ORG as WebhookCredential['orgId'],
  workspaceId: WS as WebhookCredential['workspaceId'],
  eventName: 'guest.message.received',
  channel: 'webchat',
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
    if (input.workspaceId !== WS || input.slug !== 'website-chat') return { kind: 'not_found' };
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

const PASSED: EventCheck[] = [{ k: 'Authentication', ok: true, d: 'Signed channel webhook' }];

function result(patch: Partial<PublishResult> = {}): PublishResult {
  const event = {
    id: EVT,
    status: 'accepted',
    reason: null,
    correlationId: 'cor_01kbqz3t5ee8j9w0r5w1y2z3a4',
  } as unknown as WeirEvent;
  return {
    event,
    accepted: true,
    checks: PASSED,
    duplicateOf: null,
    routed: { runIds: [], turnIds: [], resumedRunIds: [] },
    ledgerSeq: 1,
    ...patch,
  };
}

type Mode = 'accept' | 'duplicate' | 'blocked' | 'rate' | 'taken';
let mode: Mode = 'accept';
const receiveWebchat = vi.fn(
  async (_webhook: WebhookCredential, body: unknown): Promise<ReceivedGuestMessage> => {
    const conversationId = (body as { conversationId: string }).conversationId;
    if (mode === 'taken') throw new Conflict('This conversation belongs to another channel.');
    if (mode === 'duplicate') {
      return {
        conversationId,
        result: result({ accepted: false, duplicateOf: EARLIER as never }),
      };
    }
    if (mode === 'blocked') {
      const checks: EventCheck[] = [{ k: 'Hop limit', ok: false, d: '9 of 8' }];
      const event = {
        id: EVT,
        status: 'blocked',
        reason: 'Hop limit exceeded (9 of 8): possible loop between flows or agents',
      } as unknown as WeirEvent;
      return { conversationId, result: result({ accepted: false, checks, event }) };
    }
    if (mode === 'rate') {
      const checks: EventCheck[] = [
        {
          k: 'Rate limit',
          ok: false,
          d: 'No capacity left for this channel: 300 events per minute',
        },
      ];
      const event = {
        id: EVT,
        status: 'blocked',
        reason: 'Rate limit reached for this channel: 300 events per minute',
      } as unknown as WeirEvent;
      const rateLimit = { limit: 300, remaining: 0, resetSeconds: 60, retryAfterSeconds: 2 };
      return { conversationId, result: result({ accepted: false, checks, event, rateLimit }) };
    }
    return { conversationId, result: result() };
  },
);

const listReplies = vi.fn(async (_webhook: WebhookCredential, query: unknown) => {
  if ((query as { conversationId?: string }).conversationId !== 'web-conv-0001') {
    throw new NotFound('No conversation with that ID.');
  }
  return {
    messages: [
      { id: 'msg_01kbqz3t5ee8j9w0r5w1y2z3a4', text: 'Hi Amelia!', sentAt: NOW.toISOString() },
    ],
    writing: [{ id: 'turn_01kbqz3t5ee8j9w0r5w1y2z3a5', text: 'Check-in is from' }],
  };
});

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({
    logger,
    clock: { now: () => NOW } as never,
    deps: { authenticateHook, receiveWebchat, listReplies },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  mode = 'accept';
  authenticateHook.mockClear();
  receiveWebchat.mockClear();
  listReplies.mockClear();
  logLines.length = 0;
});

const MESSAGE = 'Can we check in early at 12:30? Amelia Hart, AA-24811';
const body = {
  messageId: 'm-1',
  conversationId: 'web-conv-0001',
  message: MESSAGE,
  guest: { name: 'Amelia Hart', reservationId: 'AA-24811' },
};

const deliver = (
  opts: { payload?: string; signature?: string | null; contentType?: string; url?: string } = {},
) => {
  const payload = opts.payload ?? JSON.stringify(body);
  const signature =
    opts.signature === undefined ? signWebhookBody(SECRET, payload, T) : opts.signature;
  return app.inject({
    method: 'POST',
    url: opts.url ?? `/v1/hooks/${WS}/website-chat`,
    headers: {
      'content-type': opts.contentType ?? 'application/json',
      ...(signature === null ? {} : { 'weir-signature': signature }),
    },
    payload,
  });
};

describe('POST /v1/hooks/{workspaceId}/{slug}', () => {
  it('accepts a signed message with 202, verifying the exact bytes', async () => {
    const res = await deliver();
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ eventId: EVT, conversationId: 'web-conv-0001' });
    expect(receiveWebchat).toHaveBeenCalledWith(webhook, body);
    expect(logLines.join('')).not.toContain('Amelia');
    // Not '12:30': the time of the log line itself can contain that.
    expect(logLines.join('')).not.toContain('check in early');
  });

  it('answers a resend with 200 and the original event', async () => {
    mode = 'duplicate';
    const res = await deliver();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      eventId: EARLIER,
      conversationId: 'web-conv-0001',
      duplicate: true,
    });
  });

  it('returns 422 problem details with the checks when the gateway blocks it', async () => {
    mode = 'blocked';
    const res = await deliver();
    expect(res.statusCode).toBe(422);
    expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    expect(res.json()).toMatchObject({
      code: 'gateway_blocked',
      detail: 'Hop limit exceeded (9 of 8): possible loop between flows or agents',
      eventId: EVT,
      checks: [{ k: 'Hop limit', ok: false }],
    });
  });

  it('returns 429 with Retry-After when the rate limit blocks it (D-131)', async () => {
    mode = 'rate';
    const res = await deliver();
    expect(res.statusCode).toBe(429);
    expect(res.headers).toMatchObject({
      'retry-after': '2',
      'ratelimit-limit': '300',
      'ratelimit-remaining': '0',
    });
    expect(res.json()).toMatchObject({
      code: 'rate_limited',
      detail: 'Rate limit reached for this channel: 300 events per minute',
      eventId: EVT,
      retryAfter: 2,
      checks: [{ k: 'Rate limit', ok: false }],
    });
  });

  it('returns 409 when the conversation belongs to another channel', async () => {
    mode = 'taken';
    const res = await deliver();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ detail: 'This conversation belongs to another channel.' });
  });

  it('refuses unknown endpoints with 404 and bad signatures with 401, storing nothing', async () => {
    const unknown = await deliver({ url: `/v1/hooks/${WS}/nope` });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json()).toMatchObject({ detail: 'No webhook at this address.' });

    const cases = [
      null,
      'garbage',
      signWebhookBody('whsec_other', JSON.stringify(body), T),
      signWebhookBody(SECRET, JSON.stringify(body), T - 301),
      signWebhookBody(SECRET, `${JSON.stringify(body)} `, T),
    ];
    for (const signature of cases) {
      const res = await deliver({ signature });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({
        detail: 'The signature is missing, expired or does not match.',
      });
    }
    expect(receiveWebchat).not.toHaveBeenCalled();
    const log = logLines.join('');
    expect(log).toContain('webhook signature refused');
    expect(log).toContain(WHK);
    expect(log).not.toContain('Amelia');
  });

  it('needs JSON, at most 64 KB, and valid JSON once signed', async () => {
    expect((await deliver({ contentType: 'text/plain' })).statusCode).toBe(415);
    const big = JSON.stringify({ ...body, message: 'x'.repeat(HOOK_BODY_MAX_BYTES) });
    expect((await deliver({ payload: big })).statusCode).toBe(413);
    const bad = await deliver({ payload: '{not json' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({
      title: 'Bad request',
      code: 'invalid_json',
      detail: 'The request body is not valid JSON.',
    });
  });
});

describe('POST /v1/hooks/{workspaceId}/{slug}/replies', () => {
  const poll = (query: object, signature?: string | null) => {
    const payload = JSON.stringify(query);
    return deliver({
      payload,
      url: `/v1/hooks/${WS}/website-chat/replies`,
      signature: signature === undefined ? signWebhookBody(SECRET, payload, T) : signature,
    });
  };

  it('returns the replies of a conversation the endpoint started', async () => {
    const res = await poll({ conversationId: 'web-conv-0001' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      messages: [
        { id: 'msg_01kbqz3t5ee8j9w0r5w1y2z3a4', text: 'Hi Amelia!', sentAt: NOW.toISOString() },
      ],
      // D-272: a reply being written, shown as it grows.
      writing: [{ id: 'turn_01kbqz3t5ee8j9w0r5w1y2z3a5', text: 'Check-in is from' }],
    });
  });

  it('is signed like deliveries and answers 404 for other conversations', async () => {
    expect((await poll({ conversationId: 'web-conv-0001' }, null)).statusCode).toBe(401);
    const other = await poll({ conversationId: 'web-conv-0099' });
    expect(other.statusCode).toBe(404);
    expect(other.json()).toMatchObject({ detail: 'No conversation with that ID.' });
  });
});
