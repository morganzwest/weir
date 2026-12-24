import { describe, expect, it, vi } from 'vitest';
import { parseRetryAfter, WeirClient } from './client';
import { WeirApiError } from './errors';

const KEY = 'cdt_test_key';
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
  });

const problem = (status: number, code: string, extra: Record<string, unknown> = {}) => ({
  type: `https://weir.morganwest.me/docs/problems/${code}`,
  title: 'Too many requests',
  status,
  detail: 'Slow down.',
  code,
  ...extra,
});

function client(responses: Response[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return next;
  });
  const sleep = vi.fn(async (_ms: number) => {});
  const c = new WeirClient({
    apiKey: KEY,
    baseUrl: 'https://api.weir.morganwest.me/',
    fetch,
    sleep,
  });
  return { c, fetch, sleep };
}

const requestOf = (fetch: ReturnType<typeof client>['fetch'], call = 0) => {
  const [url, init] = fetch.mock.calls[call] as [URL, RequestInit];
  return { url: String(url), init, headers: init.headers as Record<string, string> };
};

describe('WeirClient', () => {
  it('publishes an event with the API key and idempotency key', async () => {
    const accepted = { event: { id: 'evt_1' }, runs: [{ id: 'run_1' }], checks: [] };
    const { c, fetch } = client([json(202, accepted)]);
    const result = await c.events.publish(
      { name: 'guest.checkin.early_request', data: { reservationId: 'AA-1' } },
      { idempotencyKey: 'AA-1:early' },
    );
    expect(result).toEqual(accepted);
    const { url, init, headers } = requestOf(fetch);
    expect(url).toBe('https://api.weir.morganwest.me/v1/events');
    expect(init.method).toBe('POST');
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    expect(headers['idempotency-key']).toBe('AA-1:early');
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'guest.checkin.early_request',
      data: { reservationId: 'AA-1' },
    });
  });

  it('lists, gets, cancels and pages through runs; encodes path parts', async () => {
    const run = { id: 'run_1', status: 'queued' };
    const { c, fetch } = client([
      json(200, { items: [run], nextCursor: null }),
      json(200, { ...run, steps: [] }),
      json(200, { runId: 'run_1', status: 'cancelled' }),
      json(200, { items: [run], nextCursor: 'abc' }),
      json(200, { items: [{ ...run, id: 'run_2' }], nextCursor: null }),
      json(202, { event: {}, runs: [], checks: [] }),
    ]);
    await c.runs.list({ status: 'failed', test: true, limit: 10 });
    expect(requestOf(fetch, 0).url).toBe(
      'https://api.weir.morganwest.me/v1/runs?status=failed&test=true&limit=10',
    );
    await c.runs.get('run_1');
    expect(requestOf(fetch, 1).url).toBe('https://api.weir.morganwest.me/v1/runs/run_1');
    expect(await c.runs.cancel('run_1')).toEqual({ runId: 'run_1', status: 'cancelled' });
    expect(requestOf(fetch, 2).init.method).toBe('POST');
    const ids: string[] = [];
    for await (const item of c.runs.all({ flowId: 'flw_1' })) ids.push(item.id);
    expect(ids).toEqual(['run_1', 'run_2']);
    expect(requestOf(fetch, 4).url).toContain('cursor=abc');
    await c.contracts.call('a/b', {});
    expect(requestOf(fetch, 5).url).toBe('https://api.weir.morganwest.me/v1/contracts/a%2Fb');
  });

  it('retries 429 and 503 honouring Retry-After, then succeeds', async () => {
    const { c, fetch, sleep } = client([
      json(429, problem(429, 'rate_limited'), { 'retry-after': '3' }),
      json(503, problem(503, 'unavailable')),
      json(200, { items: [], nextCursor: null }),
    ]);
    await expect(c.approvals.list()).resolves.toEqual({ items: [], nextCursor: null });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls[0]?.[0]).toBe(3000);
    // No Retry-After: exponential backoff from 500 ms with a little jitter.
    expect(sleep.mock.calls[1]?.[0]).toBeGreaterThanOrEqual(1000);
    expect(sleep.mock.calls[1]?.[0]).toBeLessThanOrEqual(1250);
  });

  it('gives up after maxRetries with a typed WeirApiError carrying the problem', async () => {
    const blocked = problem(429, 'rate_limited', { checks: [{ k: 'Rate limit', ok: false }] });
    const { c, fetch } = client([
      json(429, blocked, { 'retry-after': '1' }),
      json(429, blocked, { 'retry-after': '1' }),
      json(429, blocked, { 'retry-after': '2' }),
    ]);
    const error = await c.events.publish({ name: 'a.b' }).catch((e: unknown) => e);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(error).toBeInstanceOf(WeirApiError);
    expect(error).toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfter: 2,
      message: 'Slow down.',
    });
    expect((error as WeirApiError).problem.checks).toEqual([{ k: 'Rate limit', ok: false }]);
  });

  it('does not retry other errors, and maps bodies that are not problem details', async () => {
    const { c, fetch } = client([
      json(422, problem(422, 'gateway_blocked', { errors: [{ path: 'data', message: 'x' }] })),
      new Response('<html>bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }),
    ]);
    const blocked = (await c.events.publish({ name: 'a.b' }).catch((e) => e)) as WeirApiError;
    expect(blocked.code).toBe('gateway_blocked');
    expect(blocked.errors).toEqual([{ path: 'data', message: 'x' }]);
    const gateway = (await c.runs.get('run_1').catch((e) => e)) as WeirApiError;
    expect(gateway).toMatchObject({ status: 502, code: 'http_error', title: 'Bad Gateway' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    const now = Date.parse('2026-12-06T10:00:00Z');
    expect(parseRetryAfter('7', now)).toBe(7);
    expect(parseRetryAfter('Sun, 06 Dec 2026 10:00:05 GMT', now)).toBe(5);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
  });
});
