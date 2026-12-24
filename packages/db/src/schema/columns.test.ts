import { describe, expect, it } from 'vitest';
import { toIsoUtc } from './columns';

describe('toIsoUtc (D-58)', () => {
  it('normalises Postgres text output to ISO 8601 UTC with milliseconds', () => {
    expect(toIsoUtc('2026-12-05 10:00:00.123456+00')).toBe('2026-12-05T10:00:00.123Z');
    expect(toIsoUtc('2026-12-05 10:00:00+00')).toBe('2026-12-05T10:00:00.000Z');
  });

  it('converts other offsets to UTC', () => {
    expect(toIsoUtc('2026-12-05 10:00:00.5+01:30')).toBe('2026-12-05T08:30:00.500Z');
    expect(toIsoUtc('2026-12-05T10:00:00-05')).toBe('2026-12-05T15:00:00.000Z');
  });

  it('accepts ISO strings and Date objects', () => {
    expect(toIsoUtc('2026-12-05T10:00:00.000Z')).toBe('2026-12-05T10:00:00.000Z');
    expect(toIsoUtc(new Date(Date.UTC(2026, 11, 5)))).toBe('2026-12-05T00:00:00.000Z');
  });

  it('rejects text that is not a timestamp', () => {
    expect(() => toIsoUtc('yesterday')).toThrow(RangeError);
    expect(() => toIsoUtc('2026-13-45 99:00:00+00')).toThrow(RangeError);
  });
});
