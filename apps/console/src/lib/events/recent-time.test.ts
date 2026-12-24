import { describe, expect, it } from 'vitest';
import { formatRecentTime } from './recent-time';

const now = new Date('2026-12-06T10:00:00Z');

describe('formatRecentTime', () => {
  it('shows HH:mm:ss for today', () => {
    expect(formatRecentTime('2026-12-06T08:04:05Z', 'Europe/London', now)).toBe('08:04:05');
  });
  it('says Yesterday for the previous calendar day', () => {
    expect(formatRecentTime('2026-12-05T23:19:08Z', 'Europe/London', now)).toBe('Yesterday, 23:19');
  });
  it('shows the day and month for earlier rows', () => {
    expect(formatRecentTime('2026-12-03T09:12:00Z', 'Europe/London', now)).toBe('3 Dec, 09:12');
  });
  it('uses the organisation time zone for the day boundary', () => {
    // 23:30 UTC on the 5th is already the 6th in Tokyo.
    expect(formatRecentTime('2026-12-05T23:30:00Z', 'Asia/Tokyo', now)).toBe('08:30:00');
    expect(formatRecentTime('2026-12-06T01:00:00Z', 'America/New_York', now)).toBe(
      'Yesterday, 20:00',
    );
  });
});
