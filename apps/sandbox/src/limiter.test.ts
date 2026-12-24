import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLimiter } from './limiter';

afterEach(() => {
  vi.useRealTimers();
});

describe('execution limiter (D-100)', () => {
  it('grants up to the concurrency at once and queues the rest in order', async () => {
    const limiter = createLimiter({ concurrency: 2, maxQueue: 5, maxWaitMs: 1_000 });
    const first = await limiter.acquire();
    const second = await limiter.acquire();
    expect(limiter.active).toBe(2);

    const order: number[] = [];
    const third = limiter.acquire().then((release) => {
      order.push(3);
      return release;
    });
    const fourth = limiter.acquire().then((release) => {
      order.push(4);
      return release;
    });
    expect(limiter.waiting).toBe(2);

    first?.();
    first?.(); // releasing twice frees one slot only
    (await third)?.();
    second?.();
    (await fourth)?.();
    expect(order).toEqual([3, 4]);
    expect(limiter.active).toBe(0);
    expect(limiter.waiting).toBe(0);
  });

  it('refuses at once when the queue is full', async () => {
    const limiter = createLimiter({ concurrency: 1, maxQueue: 1, maxWaitMs: 1_000 });
    await limiter.acquire();
    void limiter.acquire();
    expect(await limiter.acquire()).toBeUndefined();
  });

  it('gives up after the longest wait', async () => {
    vi.useFakeTimers();
    const limiter = createLimiter({ concurrency: 1, maxQueue: 1, maxWaitMs: 100 });
    const held = await limiter.acquire();
    const waiting = limiter.acquire();
    await vi.advanceTimersByTimeAsync(100);
    expect(await waiting).toBeUndefined();
    expect(limiter.waiting).toBe(0);
    held?.();
    expect(limiter.active).toBe(0);
  });
});
