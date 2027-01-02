import {
  SANDBOX_FETCH_MAX_CALLS,
  SANDBOX_FETCH_RESPONSE_MAX_BYTES,
  SANDBOX_SIMULATED_BODY_MAX_CHARS,
} from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import { createFetchBridge } from './callback';

const capability = {
  callbackUrl: 'http://engine:3002/sandbox/fetch',
  token: 'cap_token_0123456789',
  connectionIds: ['con_pms'],
};
const answer = { status: 201, headers: { 'content-type': 'application/json' }, body: { id: 1 } };
const ok = () => new Response(JSON.stringify(answer), { status: 200 });

describe('weir.fetch bridge', () => {
  it('posts the connection and request with the token and returns the checked answer', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const bridge = createFetchBridge({
      capability,
      signal: new AbortController().signal,
      headers: { traceparent: 'tp' },
      fetchImpl,
    });
    expect(JSON.parse(await bridge('con_pms', JSON.stringify({ path: '/r/1' })))).toEqual(answer);
    expect(fetchImpl).toHaveBeenCalledWith(capability.callbackUrl, {
      method: 'POST',
      headers: {
        traceparent: 'tp',
        authorization: 'Bearer cap_token_0123456789',
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ connectionId: 'con_pms', request: { method: 'GET', path: '/r/1' } }),
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
  });

  it(`allows at most ${SANDBOX_FETCH_MAX_CALLS} calls per execution`, async () => {
    const bridge = createFetchBridge({
      capability,
      signal: new AbortController().signal,
      fetchImpl: async () => ok(),
    });
    for (let i = 0; i < SANDBOX_FETCH_MAX_CALLS; i += 1) await bridge('con_pms', '{}');
    await expect(bridge('con_pms', '{}')).rejects.toThrow(/at most 20 times/);
  });

  it('refuses an answer over the size limit', async () => {
    const big = JSON.stringify({ ...answer, body: 'x'.repeat(SANDBOX_FETCH_RESPONSE_MAX_BYTES) });
    const bridge = createFetchBridge({
      capability,
      signal: new AbortController().signal,
      fetchImpl: async () => new Response(big, { status: 200 }),
    });
    await expect(bridge('con_pms', '{}')).rejects.toThrow(/larger than 1024 KB/);
  });

  it('refuses an answer that does not match the protocol', async () => {
    const bridge = createFetchBridge({
      capability,
      signal: new AbortController().signal,
      fetchImpl: async () => new Response('{"nope":1}', { status: 200 }),
    });
    await expect(bridge('con_pms', '{}')).rejects.toThrow(/unreadable answer/);
  });

  it('says the engine could not be reached without leaking the URL or token', async () => {
    const bridge = createFetchBridge({
      capability,
      signal: new AbortController().signal,
      fetchImpl: async () => {
        throw new TypeError('fetch failed http://engine:3002 cap_token_0123456789');
      },
    });
    await expect(bridge('con_pms', '{}')).rejects.toThrow(
      'weir.fetch could not reach the engine. Try again later.',
    );
  });

  it('uses a generic message when a refusal is not problem details', async () => {
    const bridge = createFetchBridge({
      capability,
      signal: new AbortController().signal,
      fetchImpl: async () => new Response('gateway down', { status: 502 }),
    });
    await expect(bridge('con_pms', '{}')).rejects.toThrow(
      'weir.fetch was refused: The engine refused the call.',
    );
  });

  it('needs a connection ID string', async () => {
    const bridge = createFetchBridge({ capability, signal: new AbortController().signal });
    await expect(bridge(42, '{}')).rejects.toThrow(TypeError);
  });

  it('reports a simulated call with header names only and a long body cut (ADR 0009)', async () => {
    const seen: unknown[] = [];
    const bridgeFor = (body: unknown) =>
      createFetchBridge({
        capability,
        signal: new AbortController().signal,
        fetchImpl: async () => Response.json(body),
        onSimulated: (request) => seen.push(request),
      });
    const simulated = { status: 200, headers: {}, body: {}, simulated: true };
    const request = {
      method: 'POST',
      path: '/bookings',
      query: { dry: false },
      headers: { 'X-Key': 'secret' },
      body: { nights: 2 },
    };
    const result = await bridgeFor(simulated)('con_pms', JSON.stringify(request));
    expect(JSON.parse(result)).toEqual(simulated);
    expect(seen).toEqual([{ ...request, connectionId: 'con_pms', headers: ['X-Key'] }]);

    await bridgeFor(simulated)('con_pms', JSON.stringify({ ...request, body: 'x'.repeat(9_000) }));
    expect((seen[1] as { body: string }).body).toHaveLength(SANDBOX_SIMULATED_BODY_MAX_CHARS + 1);

    await bridgeFor(answer)('con_pms', JSON.stringify(request));
    expect(seen).toHaveLength(2);
  });
});
