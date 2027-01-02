import { describe, expect, it } from 'vitest';
import { latestDueTime } from './schedule-due';

const LONDON = 'Europe/London';

function due(cron: string, after: string, now: string, timeZone = LONDON): string | null {
  return latestDueTime(cron, timeZone, new Date(after), new Date(now))?.toISOString() ?? null;
}

/** Every time a scheduler that looks once a minute would run, from `after` until `until`. */
function runsBetween(cron: string, after: string, until: string, timeZone = LONDON): string[] {
  const runs: string[] = [];
  let through = new Date(after);
  for (let now = Date.parse(after); now <= Date.parse(until); now += 60_000) {
    const time = latestDueTime(cron, timeZone, through, new Date(now));
    if (!time) continue;
    runs.push(time.toISOString());
    through = time;
  }
  return runs;
}

describe('latestDueTime (FR-20, ADR 0010)', () => {
  it('is due from the scheduled minute on, in the organisation’s time zone', () => {
    const after = '2026-07-01T08:00:00.000Z';
    expect(due('0 9 * * *', after, '2026-07-02T07:59:59.999Z')).toBeNull();
    expect(due('0 9 * * *', after, '2026-07-02T08:00:00.000Z')).toBe('2026-07-02T08:00:00.000Z');
    expect(due('0 9 * * *', after, '2026-07-02T08:00:41.000Z')).toBe('2026-07-02T08:00:00.000Z');
    expect(due('0 9 * * *', after, '2026-07-02T13:00:00.000Z', 'America/New_York')).toBe(
      '2026-07-02T13:00:00.000Z',
    );
  });

  it('is not due again once its time is dealt with', () => {
    const time = '2026-07-02T08:00:00.000Z';
    expect(due('0 9 * * *', time, time)).toBeNull();
    expect(due('0 9 * * *', time, '2026-07-02T08:00:59.000Z')).toBeNull();
  });

  it('returns only the latest of several missed times, however long the gap', () => {
    expect(due('0 9 * * *', '2026-07-01T08:00:00Z', '2026-07-05T12:00:00Z')).toBe(
      '2026-07-05T08:00:00.000Z',
    );
    expect(due('*/5 * * * *', '2026-07-01T08:00:00Z', '2026-07-05T12:03:10Z')).toBe(
      '2026-07-05T12:00:00.000Z',
    );
    expect(due('* * * * *', '2025-07-01T08:00:00Z', '2026-07-05T12:03:10Z')).toBe(
      '2026-07-05T12:03:00.000Z',
    );
    expect(due('0 9 1 * *', '2026-01-15T00:00:00Z', '2026-07-20T12:00:00Z')).toBe(
      '2026-07-01T08:00:00.000Z',
    );
    expect(due('0 9 1 1 *', '2024-06-01T00:00:00Z', '2026-07-20T12:00:00Z')).toBe(
      '2026-01-01T09:00:00.000Z',
    );
  });

  it('runs a daily time that the spring change skips once, an hour later by the clock', () => {
    expect(runsBetween('30 1 * * *', '2026-03-29T00:00:00Z', '2026-03-29T04:00:00Z')).toEqual([
      '2026-03-29T01:30:00.000Z',
    ]);
    expect(due('30 1 * * *', '2026-03-29T01:30:00Z', '2026-03-30T00:30:00Z')).toBe(
      '2026-03-30T00:30:00.000Z',
    );
    // Found as well when the engine was down at that time.
    expect(due('30 1 * * *', '2026-03-28T01:30:00Z', '2026-03-29T02:10:00Z')).toBe(
      '2026-03-29T01:30:00.000Z',
    );
  });

  it('keeps every time of the skipped hour', () => {
    expect(runsBetween('15,45 1 * * *', '2026-03-29T00:00:00Z', '2026-03-29T04:00:00Z')).toEqual([
      '2026-03-29T01:15:00.000Z',
      '2026-03-29T01:45:00.000Z',
    ]);
  });

  it('runs a daily time that the autumn change repeats once', () => {
    expect(runsBetween('30 1 * * *', '2026-10-25T00:00:00Z', '2026-10-25T04:00:00Z')).toEqual([
      '2026-10-25T00:30:00.000Z',
    ]);
    expect(due('30 1 * * *', '2026-10-25T00:30:00Z', '2026-10-26T01:30:00Z')).toBe(
      '2026-10-26T01:30:00.000Z',
    );
  });

  it('keeps an hourly schedule hourly through both changes', () => {
    expect(runsBetween('0 * * * *', '2026-03-29T00:00:00Z', '2026-03-29T03:00:00Z')).toHaveLength(
      3,
    );
    expect(runsBetween('0 * * * *', '2026-10-24T23:00:00Z', '2026-10-25T03:00:00Z')).toHaveLength(
      4,
    );
  });

  it('is never due for a date that does not exist, or an expression or zone it cannot read', () => {
    const [after, now] = ['2026-01-01T00:00:00Z', '2026-12-31T00:00:00Z'];
    expect(due('0 9 30 2 *', after, now)).toBeNull();
    expect(due('0 9 * *', after, now)).toBeNull();
    expect(due('0 9 * * *', after, now, 'Mars/Olympus_Mons')).toBeNull();
  });
});
