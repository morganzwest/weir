import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backoffDelay, createNotificationListener } from './listener';

const fakePg = vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  /** A stand-in for pg.Client whose connect and queries the test controls. */
  class FakeClient extends EventEmitter {
    static instances: FakeClient[] = [];
    static failConnect = false;
    /** When true, `select 1` never settles: a half-open socket. */
    static stallKeepalive = false;

    readonly queries: string[] = [];
    ended = false;

    constructor(readonly config: Record<string, unknown>) {
      super();
      FakeClient.instances.push(this);
    }

    async connect(): Promise<void> {
      if (FakeClient.failConnect) throw new Error('connect ECONNREFUSED');
    }

    query(text: string): Promise<unknown> {
      this.queries.push(text);
      if (text === 'select 1' && FakeClient.stallKeepalive) return new Promise(() => undefined);
      return Promise.resolve({ rows: [] });
    }

    async end(): Promise<void> {
      this.ended = true;
    }
  }
  return { FakeClient };
});
const { FakeClient } = await fakePg;

vi.mock('pg', async () => ({ default: { Client: (await fakePg).FakeClient } }));

describe('backoffDelay', () => {
  const bounds = { baseMs: 500, maxMs: 15_000 };

  it('doubles the ceiling per attempt up to the maximum, with full jitter below it', () => {
    const top = () => 0.999_999;
    expect(backoffDelay(0, bounds, top)).toBe(499);
    expect(backoffDelay(1, bounds, top)).toBe(999);
    expect(backoffDelay(3, bounds, top)).toBe(3_999);
    expect(backoffDelay(10, bounds, top)).toBe(14_999);
    expect(backoffDelay(1_000, bounds, top)).toBe(14_999);
    expect(backoffDelay(5, bounds, () => 0)).toBe(0);
  });
});

describe('notification listener with a fake client', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeClient.instances = [];
    FakeClient.failConnect = false;
    FakeClient.stallKeepalive = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const create = (overrides: Partial<Parameters<typeof createNotificationListener>[0]> = {}) => {
    const onConnected = vi.fn();
    const onDisconnected = vi.fn<(error: Error) => void>();
    const listener = createNotificationListener({
      url: 'postgres://fake/db',
      onNotification: () => undefined,
      onConnected,
      onDisconnected,
      backoff: { baseMs: 100, maxMs: 1_000 },
      keepaliveMs: 1_000,
      random: () => 0,
      ...overrides,
    });
    return { listener, onConnected, onDisconnected };
  };

  it('reports a failed first connect as an outage once, and recovers on a later attempt', async () => {
    FakeClient.failConnect = true;
    const { listener, onConnected, onDisconnected } = create();
    await listener.listen('ws:ws_a');
    expect(listener.connected).toBe(false);
    // The caller (the live hub) starts polling on this; before the fix it was never called.
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected.mock.calls[0]?.[0].message).toBe('connect ECONNREFUSED');

    // Further failed retries of the same outage are not reported again.
    await vi.advanceTimersByTimeAsync(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(FakeClient.instances.length).toBeGreaterThanOrEqual(3);
    expect(onDisconnected).toHaveBeenCalledTimes(1);

    FakeClient.failConnect = false;
    await vi.advanceTimersByTimeAsync(10);
    expect(listener.connected).toBe(true);
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(FakeClient.instances.at(-1)?.queries).toContain('LISTEN "ws:ws_a"');

    // A later loss is a new outage and is reported.
    FakeClient.instances.at(-1)?.emit('error', new Error('terminated'));
    expect(onDisconnected).toHaveBeenCalledTimes(2);
    await listener.close();
  });

  it('opens the LISTEN client with TCP keepalive', async () => {
    const { listener } = create();
    await listener.listen('ws:ws_a');
    expect(FakeClient.instances[0]?.config).toMatchObject({ keepAlive: true });
    await listener.close();
  });

  it('counts a keepalive query that never answers as a lost connection and reconnects', async () => {
    const { listener, onConnected, onDisconnected } = create({ keepaliveTimeoutMs: 2_000 });
    await listener.listen('ws:ws_a');
    expect(onConnected).toHaveBeenCalledTimes(1);
    const first = FakeClient.instances[0];

    FakeClient.stallKeepalive = true;
    await vi.advanceTimersByTimeAsync(1_000); // keepalive sent, hangs
    expect(first?.queries.filter((q) => q === 'select 1')).toHaveLength(1);
    expect(listener.connected).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000); // a second tick does not stack another query
    expect(first?.queries.filter((q) => q === 'select 1')).toHaveLength(1);

    FakeClient.stallKeepalive = false;
    await vi.advanceTimersByTimeAsync(1_000); // the timeout fires 2 s after the query
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    expect(onDisconnected.mock.calls[0]?.[0].message).toMatch(/Keepalive query did not answer/);
    expect(first?.ended).toBe(true);

    await vi.advanceTimersByTimeAsync(10); // backoff with random() = 0
    expect(FakeClient.instances).toHaveLength(2);
    expect(listener.connected).toBe(true);
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(FakeClient.instances[1]?.queries).toContain('LISTEN "ws:ws_a"');

    // The new connection's keepalive runs normally.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeClient.instances[1]?.queries).toContain('select 1');
    expect(onDisconnected).toHaveBeenCalledTimes(1);
    await listener.close();
  });
});
