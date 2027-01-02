import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { shorten } from './shorten';

describe('shorten', () => {
  it('returns the start of a value as text', () => {
    expect(shorten('abcdef', 3)).toBe('abc');
    expect(shorten('abc', 10)).toBe('abc');
    expect(shorten(undefined, 100)).toBe('undefined');
  });

  it('keeps every UTF-16 code unit', () => {
    expect(shorten('é😀…\ud800', 5)).toBe('é😀…\ud800');
  });

  it('does not share memory with the original', () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    gc();
    const before = process.memoryUsage().heapUsed;
    const kept: string[] = [];
    for (let i = 0; i < 64; i += 1) {
      kept.push(shorten(JSON.parse(`"${'x'.repeat(1024 * 1024)}"`), 2_000));
    }
    gc();
    expect(kept).toHaveLength(64);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(16 * 1024 * 1024);
  });
});
