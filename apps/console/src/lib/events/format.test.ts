import { EVENT_COUNT_CAP } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  formatCount,
  formatDateTime,
  formatTime,
  loadMoreLabel,
  payloadBytes,
  plural,
  runsTriggered,
} from './format';

const TS = '2026-12-05T14:03:22.123Z';

describe('formats (prototype main-pages.md §0)', () => {
  it('shows table times as HH:mm:ss in the organisation time zone', () => {
    expect(formatTime(TS, 'Europe/London')).toBe('14:03:22');
    expect(formatTime(TS, 'Europe/Copenhagen')).toBe('15:03:22');
    expect(formatTime('2026-07-01T23:30:00.000Z', 'Europe/London')).toBe('00:30:00');
  });

  it('shows full date times as "5 Dec 2026, 14:03:22"', () => {
    expect(formatDateTime(TS, 'Europe/London')).toBe('5 Dec 2026, 14:03:22');
  });

  it('pluralises with en-GB numbers', () => {
    expect(plural(1, 'event')).toBe('1 event');
    expect(plural(0, 'run')).toBe('0 runs');
    expect(plural(1234, 'new event')).toBe('1,234 new events');
  });

  it('shows capped counts as "10,000+"', () => {
    expect(formatCount(42)).toBe('42');
    expect(formatCount(EVENT_COUNT_CAP)).toBe('10,000');
    expect(formatCount(EVENT_COUNT_CAP + 1)).toBe('10,000+');
  });

  it('labels the load more button with the next page size and what remains', () => {
    expect(loadMoreLabel(40)).toBe('Load 40 more of 40');
    expect(loadMoreLabel(250)).toBe('Load 100 more of 250');
    expect(loadMoreLabel(EVENT_COUNT_CAP + 1)).toBe('Load 100 more of 10,000+');
  });

  it('measures the payload in UTF-8 bytes of its JSON', () => {
    expect(payloadBytes({})).toBe(2);
    expect(payloadBytes({ a: 'é' })).toBe(10);
  });

  it('describes what an accepted event triggered', () => {
    expect(runsTriggered('evt_1', 0)).toBe('evt_1 triggered 0 runs.');
    expect(runsTriggered('evt_1', 1)).toBe('evt_1 triggered 1 run.');
  });
});
