import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EVENT_FILTERS,
  EVENT_SEARCH_MAX_LENGTH,
  EVENT_SOURCE_GROUPS,
  eventCursorSchema,
  eventFiltersToSearchParams,
  eventListFiltersSchema,
  hasActiveFilters,
  likeContains,
  parseEventFilters,
  sourceKindsFor,
} from './event-list';

const params = (query: string) => new URLSearchParams(query);

describe('parseEventFilters', () => {
  it('gives the defaults for an empty query string', () => {
    expect(parseEventFilters(params(''))).toEqual(DEFAULT_EVENT_FILTERS);
    expect(DEFAULT_EVENT_FILTERS).toEqual({ q: '', source: 'all', name: null, status: 'all' });
  });

  it('reads every filter from its URL parameter', () => {
    expect(
      parseEventFilters(params('q=AA-24811&source=inbound&name=guest.issue.report&status=blocked')),
    ).toEqual({ q: 'AA-24811', source: 'inbound', name: 'guest.issue.report', status: 'blocked' });
  });

  it('falls back to the default for each invalid value without dropping the valid ones', () => {
    expect(
      parseEventFilters(params('q=%20heating%20&source=robots&name=Not+A+Name&status=x')),
    ).toEqual({ q: 'heating', source: 'all', name: null, status: 'all' });
  });

  it('truncates an over-long search instead of refusing the page', () => {
    const long = 'a'.repeat(EVENT_SEARCH_MAX_LENGTH + 50);
    expect(parseEventFilters(params(`q=${long}`)).q).toHaveLength(EVENT_SEARCH_MAX_LENGTH);
  });

  it('accepts a plain record as Next.js passes searchParams, using the first of repeated values', () => {
    expect(parseEventFilters({ status: ['accepted', 'blocked'], source: 'people' })).toEqual({
      ...DEFAULT_EVENT_FILTERS,
      status: 'accepted',
      source: 'people',
    });
  });
});

describe('eventFiltersToSearchParams', () => {
  it('writes only the filters that differ from the defaults, in a stable order', () => {
    expect(eventFiltersToSearchParams(DEFAULT_EVENT_FILTERS).toString()).toBe('');
    expect(
      eventFiltersToSearchParams({
        q: 'cold radiator',
        source: 'agent',
        name: 'guest.issue.report',
        status: 'accepted',
      }).toString(),
    ).toBe('q=cold+radiator&source=agent&name=guest.issue.report&status=accepted');
  });

  it('round-trips through parseEventFilters', () => {
    const filters = { q: '50%_off', source: 'schedule', name: null, status: 'blocked' } as const;
    expect(parseEventFilters(eventFiltersToSearchParams(filters))).toEqual(filters);
  });
});

describe('hasActiveFilters', () => {
  it('is false only for the defaults', () => {
    expect(hasActiveFilters(DEFAULT_EVENT_FILTERS)).toBe(false);
    expect(hasActiveFilters({ ...DEFAULT_EVENT_FILTERS, q: 'x' })).toBe(true);
    expect(hasActiveFilters({ ...DEFAULT_EVENT_FILTERS, source: 'flow' })).toBe(true);
    expect(hasActiveFilters({ ...DEFAULT_EVENT_FILTERS, name: 'a.b' })).toBe(true);
    expect(hasActiveFilters({ ...DEFAULT_EVENT_FILTERS, status: 'blocked' })).toBe(true);
  });
});

describe('source groups', () => {
  it('has the prototype labels in the prototype order', () => {
    expect(Object.entries(EVENT_SOURCE_GROUPS).map(([key, group]) => [key, group.label])).toEqual([
      ['all', 'All sources'],
      ['agent', 'Agents'],
      ['flow', 'Flows'],
      ['inbound', 'Webhooks and channels'],
      ['schedule', 'Schedules'],
      ['people', 'People and API'],
    ]);
  });

  it('maps each group to its source kinds', () => {
    expect(sourceKindsFor('all')).toBeNull();
    expect(sourceKindsFor('inbound')).toEqual(['webhook', 'channel']);
    expect(sourceKindsFor('people')).toEqual(['human', 'api', 'mcp']);
    expect(sourceKindsFor('agent')).toEqual(['agent']);
  });
});

describe('likeContains', () => {
  it('escapes LIKE wildcards and the escape character so the search is literal', () => {
    expect(likeContains('50%_off\\now')).toBe('%50\\%\\_off\\\\now%');
  });
});

describe('eventListFiltersSchema', () => {
  it('refuses unknown values from a client instead of guessing', () => {
    expect(
      eventListFiltersSchema.safeParse({ ...DEFAULT_EVENT_FILTERS, source: 'robots' }).success,
    ).toBe(false);
    expect(
      eventListFiltersSchema.safeParse({ ...DEFAULT_EVENT_FILTERS, q: 'x'.repeat(201) }).success,
    ).toBe(false);
  });
});

describe('eventCursorSchema', () => {
  it('needs an ISO timestamp and an event ID', () => {
    expect(
      eventCursorSchema.safeParse({
        ts: '2026-12-05T10:00:00.000Z',
        id: 'evt_01jkf8v6m4e4w8q3a2b1c0d9e8',
      }).success,
    ).toBe(true);
    expect(eventCursorSchema.safeParse({ ts: 'yesterday', id: 'evt_x' }).success).toBe(false);
  });
});
