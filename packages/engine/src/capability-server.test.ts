// Unit tests for the capability callback endpoint with a fake attempt check and connection
// fetcher (the database path is covered by code.int.test.ts).

import type { AddressInfo } from 'node:net';
import type { TenantCtx } from '@weir/db';
import { createFakeClock } from '@weir/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type CapabilityClaims, createCapabilityKeys } from './capability';
import {
  CAPABILITY_CALLBACK_PATH,
  CAPABILITY_COPY,
  callIdempotencyKey,
  createCapabilityServer,
} from './capability-server';
import { type ConnectionCall, ConnectionCallError } from './connection-fetcher';

const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const keys = createCapabilityKeys('capability-secret-for-tests-0123456789');
const tenant = {
  orgId: 'org_1',
  workspaceIds: ['ws_1'],
  actor: { kind: 'system' },
} as unknown as TenantCtx;

const claims = (over: Partial<CapabilityClaims> = {}): CapabilityClaims => ({
  orgId: 'org_1',
  workspaceId: 'ws_1',
  runId: 'run_1',
  nodeId: 'n3',
  attempt: 1,
  idempotencyKey: 'run_1:n3:1',
  connectionIds: ['con_pms'],
  simulate: false,
  expiresAt: clock.nowMs() + 15_000,
  ...over,
});

let live = true;
const calls: ConnectionCall[] = [];
let answer: (call: ConnectionCall) => Promise<unknown> = async () => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: { unit: '4B' },
});

const server = createCapabilityServer({
  keys,
  clock,
  checkAttempt: async () => (live ? tenant : null),
  connections: {
    fetch: async (call) => {
      calls.push(call);
      return (await answer(call)) as never;
    },
  },
});
let base = '';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  live = true;
  calls.length = 0;
  answer = async () => ({ status: 200, headers: {}, body: { unit: '4B' } });
});

const body = (over: Record<string, unknown> = {}) => ({
  connectionId: 'con_pms',
  request: { method: 'GET', path: '/reservations/AA-26001' },
  ...over,
});

async function post(token: string | null, payload: unknown = body(), init: RequestInit = {}) {
  const response = await fetch(`${base}${CAPABILITY_CALLBACK_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
    ...init,
  });
  return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

describe('capability callback (SPEC §7.5, D-108)', () => {
  it("calls the granted connection with the step's idempotency key", async () => {
    const res = await post(keys.mint(claims()));
    expect(res).toEqual({ status: 200, json: { status: 200, headers: {}, body: { unit: '4B' } } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      tenant,
      runId: 'run_1',
      nodeId: 'n3',
      attempt: 1,
      connectionId: 'con_pms',
      request: { method: 'GET', path: '/reservations/AA-26001' },
    });
    expect(calls[0]?.idempotencyKey).toMatch(/^run_1:n3:1:[0-9a-f]{16}$/);
  });

  it('derives one key per request: same request same key, different request different key', () => {
    const c = claims();
    const a = callIdempotencyKey(c, body() as never);
    expect(callIdempotencyKey(c, body() as never)).toBe(a);
    expect(
      callIdempotencyKey(
        c,
        body({ request: { method: 'POST', path: '/refunds', body: { a: 1 } } }) as never,
      ),
    ).not.toBe(a);
    // An automatic retry keeps the key; a manual one starts a new series (ADR 0007).
    expect(callIdempotencyKey(claims({ attempt: 2 }), body() as never)).toBe(a);
    const manual = claims({ attempt: 2, idempotencyKey: 'run_1:n3:2' });
    expect(callIdempotencyKey(manual, body() as never)).not.toBe(a);
  });

  it('answers a call that runs out of time with 504, and a retry sends the same key', async () => {
    answer = (call) =>
      new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const late = await post(keys.mint(claims({ expiresAt: clock.nowMs() + 50 })));
    expect(late).toMatchObject({ status: 504, json: { detail: CAPABILITY_COPY.timedOut } });
    // The service may have done the work, so the next attempt must be recognised as a repeat.
    answer = async () => ({ status: 200, headers: {}, body: {} });
    expect((await post(keys.mint(claims({ attempt: 2 })))).status).toBe(200);
    expect(calls.map((c) => c.attempt)).toEqual([1, 2]);
    expect(calls[1]?.idempotencyKey).toBe(calls[0]?.idempotencyKey);
  });

  it('refuses missing, forged and expired tokens alike, before reading the body', async () => {
    const forged = createCapabilityKeys('another-capability-secret-0123456789').mint(claims());
    const expired = keys.mint(claims({ expiresAt: clock.nowMs() - 1 }));
    for (const token of [null, 'nonsense', forged, expired]) {
      const res = await post(token);
      expect(res.status).toBe(401);
      expect(res.json.detail).toBe(CAPABILITY_COPY.unauthorized);
    }
    expect(calls).toHaveLength(0);
  });

  it("passes the token's simulate claim to the connection, and its answer back (ADR 0009)", async () => {
    answer = async () => ({ status: 200, headers: {}, body: {}, simulated: true });
    const res = await post(keys.mint(claims({ simulate: true })));
    expect(calls[0]?.simulate).toBe(true);
    expect(res.json).toEqual({ status: 200, headers: {}, body: {}, simulated: true });
    await post(keys.mint(claims()));
    expect(calls[1]?.simulate).toBe(false);
  });

  it('refuses a connection outside the step grant', async () => {
    const res = await post(keys.mint(claims()), body({ connectionId: 'con_bank' }));
    expect(res.status).toBe(403);
    expect(res.json.detail).toBe('Connection con_bank is not allowed for this step.');
    expect(calls).toHaveLength(0);
  });

  it('refuses a token whose attempt is no longer running (cancelled run, retried step)', async () => {
    live = false;
    const res = await post(keys.mint(claims()));
    expect(res.status).toBe(403);
    expect(res.json.detail).toBe(CAPABILITY_COPY.attemptEnded);
    expect(calls).toHaveLength(0);
  });

  it('caps calls per attempt', async () => {
    const token = keys.mint(claims({ runId: 'run_cap' }));
    for (let i = 0; i < 20; i += 1) expect((await post(token)).status).toBe(200);
    const res = await post(token);
    expect(res.status).toBe(429);
    expect(res.json.detail).toBe(CAPABILITY_COPY.tooManyCalls);
  });

  it('refuses invalid requests', async () => {
    const token = keys.mint(claims());
    expect(
      (await post(token, { connectionId: 'con_pms', request: { path: 'https://evil' } })).status,
    ).toBe(400);
    expect((await post(token, { connectionId: 'con_pms', request: {}, extra: 1 })).status).toBe(
      400,
    );
    const res = await fetch(`${base}${CAPABILITY_CALLBACK_PATH}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
      body: 'x',
    });
    expect(res.status).toBe(415);
    const big = await post(
      token,
      body({ request: { method: 'POST', path: '/', body: 'x'.repeat(1_100_000) } }),
    );
    expect(big.status).toBe(413);
    expect((await fetch(`${base}/elsewhere`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}${CAPABILITY_CALLBACK_PATH}`)).status).toBe(405);
    expect(calls).toHaveLength(0);
  });

  it('turns connection failures into problem details without leaking details', async () => {
    const token = keys.mint(claims({ runId: 'run_fail' }));
    answer = async () => {
      throw new ConnectionCallError(
        'not_found',
        'Connection con_pms is not set up in this workspace.',
      );
    };
    expect(await post(token)).toMatchObject({
      status: 404,
      json: { detail: 'Connection con_pms is not set up in this workspace.' },
    });
    answer = async () => {
      throw new Error('connect ECONNREFUSED https://user:secret@pms.example');
    };
    const failed = await post(token);
    expect(failed.status).toBe(502);
    expect(failed.json.detail).toBe(CAPABILITY_COPY.failed);
    answer = async () => ({ status: 200, headers: {}, body: 'x'.repeat(1_100_000) });
    expect((await post(token)).json.detail).toBe(CAPABILITY_COPY.answerTooLarge);
    answer = async () => ({ status: 'nope' });
    expect((await post(token)).status).toBe(502);
  });
});
