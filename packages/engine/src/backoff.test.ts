import { describe, expect, it } from 'vitest';
import { MAX_RETRY_DELAY_MS, retryDelayMs } from './backoff';

describe('retry backoff (FR-72, D-104)', () => {
  it('doubles from 1 s for each failed attempt with no jitter at the midpoint', () => {
    const middle = () => 0.5;
    expect([1, 2, 3, 4, 5].map((attempt) => retryDelayMs(attempt, middle))).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000,
    ]);
  });

  it('applies up to 20% jitter either way from the injected random source', () => {
    expect(retryDelayMs(1, () => 0)).toBe(800);
    expect(retryDelayMs(1, () => 0.999_999)).toBeCloseTo(1_200, 0);
    expect(retryDelayMs(3, () => 0.25)).toBe(3_600);
  });

  it('never waits longer than 5 minutes, also with jitter', () => {
    expect(retryDelayMs(9, () => 0.5)).toBe(256_000);
    expect(retryDelayMs(10, () => 0.5)).toBe(MAX_RETRY_DELAY_MS);
    expect(retryDelayMs(30, () => 0.999)).toBe(MAX_RETRY_DELAY_MS);
    expect(retryDelayMs(10, () => 0)).toBe(240_000);
  });

  it('treats out-of-range randomness and attempts safely', () => {
    expect(retryDelayMs(0, () => 0.5)).toBe(1_000);
    expect(retryDelayMs(1, () => 7)).toBe(1_200);
    expect(retryDelayMs(1, () => Number.NaN)).toBe(1_000);
  });
});
