import { describe, expect, it } from 'vitest';
import { chartMax, formatAgoShort } from './format';

describe('formatAgoShort', () => {
  const at = Date.parse('2026-12-05T12:00:00Z');
  it('is the compact prototype format the bell uses', () => {
    expect(formatAgoShort('2026-12-05T11:59:58Z', at)).toBe('just now');
    expect(formatAgoShort('2026-12-05T11:59:48Z', at)).toBe('12s ago');
    expect(formatAgoShort('2026-12-05T11:56:00Z', at)).toBe('4m ago');
    expect(formatAgoShort('2026-12-05T00:13:00Z', at)).toBe('11h ago');
    expect(formatAgoShort('2026-12-02T12:00:00Z', at)).toBe('3d ago');
  });
});

describe('chart scale', () => {
  it('rounds the peak up to a multiple of 4, at least 4', () => {
    expect(chartMax(0)).toBe(4);
    expect(chartMax(4)).toBe(4);
    expect(chartMax(5)).toBe(8);
    expect(chartMax(17)).toBe(20);
  });
});
