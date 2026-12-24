import { describe, expect, it } from 'vitest';
import {
  type BrowseEntry,
  browse,
  DEFAULT_BROWSE,
  initiallyOpen,
  isFiltering,
  matchesQuery,
  parseBrowse,
  writeBrowse,
} from './browse';

const entry = (over: Partial<BrowseEntry> & Pick<BrowseEntry, 'id' | 'name'>): BrowseEntry => ({
  kind: 'mcp',
  health: 'active',
  text: [],
  activeAt: null,
  ...over,
});

const LIST: BrowseEntry[] = [
  entry({
    id: 'a',
    name: 'Property system',
    text: ['rh.get_booking'],
    activeAt: '2026-12-13T10:00Z',
  }),
  entry({ id: 'b', name: 'Billing sync', health: 'attention', kind: 'hubspot' }),
  entry({ id: 'c', name: 'aircall', health: 'paused', activeAt: '2026-12-13T12:00Z' }),
  entry({ id: 'd', name: 'Café bookings', health: 'untested', kind: 'teams' }),
];

describe('matchesQuery', () => {
  it('matches every word in any order, ignoring case and accents', () => {
    expect(matchesQuery(LIST[3] as BrowseEntry, 'BOOKINGS cafe')).toBe(true);
    expect(matchesQuery(LIST[3] as BrowseEntry, 'cafe invoices')).toBe(false);
  });

  it('searches the extra words, such as tool names', () => {
    expect(matchesQuery(LIST[0] as BrowseEntry, 'get_booking')).toBe(true);
  });

  it('matches everything for a blank query', () => {
    expect(matchesQuery(LIST[1] as BrowseEntry, '   ')).toBe(true);
  });
});

describe('browse', () => {
  it('puts what needs attention first, then not tested, active and paused, then by name', () => {
    expect(browse(LIST, DEFAULT_BROWSE).shown.map((e) => e.id)).toEqual(['b', 'd', 'a', 'c']);
  });

  it('sorts by name without regard to case', () => {
    const shown = browse(LIST, { ...DEFAULT_BROWSE, sort: 'name' }).shown;
    expect(shown.map((e) => e.id)).toEqual(['c', 'b', 'd', 'a']);
  });

  it('sorts by most recent activity, never-active last', () => {
    const shown = browse(LIST, { ...DEFAULT_BROWSE, sort: 'recent' }).shown;
    expect(shown.map((e) => e.id)).toEqual(['c', 'a', 'b', 'd']);
  });

  it('counts each facet against the other filters, not its own', () => {
    const result = browse(LIST, { ...DEFAULT_BROWSE, health: 'attention', kind: 'teams' });
    expect(result.shown).toEqual([]);
    // Status counts follow the type filter (teams) only.
    expect(result.healthCounts).toEqual({
      all: 1,
      attention: 0,
      untested: 1,
      active: 0,
      paused: 0,
    });
    // Type counts follow the status filter (attention) only.
    expect(result.kindCounts).toEqual({ all: 1, hubspot: 1 });
  });

  it('narrows the counts with the search', () => {
    const result = browse(LIST, { ...DEFAULT_BROWSE, q: 'bookings' });
    expect(result.shown.map((e) => e.id)).toEqual(['d']);
    expect(result.healthCounts.all).toBe(1);
  });
});

describe('initiallyOpen', () => {
  it('opens a short list whole', () => {
    expect([...initiallyOpen(LIST.slice(0, 3))].sort()).toEqual(['a', 'b', 'c']);
  });

  it('opens only what needs attention in a long list', () => {
    expect([...initiallyOpen(LIST)]).toEqual(['b']);
  });
});

describe('parseBrowse and writeBrowse', () => {
  it('reads known values and falls back on unknown ones', () => {
    const state = parseBrowse(new URLSearchParams('q=sync&status=paused&type=teams&sort=nope'), [
      'teams',
    ]);
    expect(state).toEqual({ q: 'sync', health: 'paused', kind: 'teams', sort: 'attention' });
    expect(parseBrowse({ status: 'broken', type: 'stripe' }, ['teams'])).toEqual(DEFAULT_BROWSE);
  });

  it('writes only what differs from the defaults and keeps other parameters', () => {
    const query = writeBrowse(new URLSearchParams('signin=connected&q=old'), {
      ...DEFAULT_BROWSE,
      health: 'attention',
    });
    expect(query.toString()).toBe('signin=connected&status=attention');
  });

  it('knows when a filter narrows the list', () => {
    expect(isFiltering(DEFAULT_BROWSE)).toBe(false);
    expect(isFiltering({ ...DEFAULT_BROWSE, q: ' x ' })).toBe(true);
    expect(isFiltering({ ...DEFAULT_BROWSE, sort: 'name' })).toBe(false);
  });
});
