import { describe, expect, it } from 'vitest';
import { secondsUntilFull, secondsUntilToken } from './rate-bucket';

describe('rate bucket timing (D-131)', () => {
  it('waits at least a second for the next token, at limit / 60 tokens per second', () => {
    expect(secondsUntilToken({ tokens: 0, limit: 60 })).toBe(1);
    expect(secondsUntilToken({ tokens: 0, limit: 6 })).toBe(10);
    expect(secondsUntilToken({ tokens: 0.5, limit: 6 })).toBe(5);
    expect(secondsUntilToken({ tokens: 0.99, limit: 6000 })).toBe(1);
    expect(secondsUntilToken({ tokens: 0, limit: 1 })).toBe(60);
  });

  it('says how long until the bucket is full again', () => {
    expect(secondsUntilFull({ tokens: 600, limit: 600 })).toBe(0);
    expect(secondsUntilFull({ tokens: 599, limit: 600 })).toBe(1);
    expect(secondsUntilFull({ tokens: 0, limit: 600 })).toBe(60);
    expect(secondsUntilFull({ tokens: 2.5, limit: 3 })).toBe(10);
  });
});
