import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RUN_FILTERS,
  hasActiveRunFilters,
  parseRunFilters,
  RUN_LIST_MAX,
  RUN_STATUS_TABS,
  RUN_TAB_STATUSES,
  runFiltersToSearchParams,
  runListFiltersSchema,
  runListRequestSchema,
  runStatusTab,
} from './run-list';
import { RUN_STATUSES } from './runs';

const FLOW = 'flw_01jr8m4xq7e2b5v9c3d6f8g0hk';

describe('parseRunFilters', () => {
  it('gives the defaults for an empty query string', () => {
    expect(parseRunFilters(new URLSearchParams(''))).toEqual(DEFAULT_RUN_FILTERS);
  });

  it('reads every filter from the URL', () => {
    expect(
      parseRunFilters(new URLSearchParams(`q=%20AA-24811%20&status=failed&flow=${FLOW}&test=1`)),
    ).toEqual({ q: 'AA-24811', status: 'failed', flowId: FLOW, test: true });
  });

  it('falls back to the default for each invalid value', () => {
    expect(
      parseRunFilters({ status: 'exploded', flow: 'not-a-flow', test: 'yes', q: ['a', 'b'] }),
    ).toEqual({ ...DEFAULT_RUN_FILTERS, q: 'a' });
  });

  it('cuts a long search to the maximum length', () => {
    expect(parseRunFilters({ q: 'x'.repeat(500) }).q).toHaveLength(200);
  });
});

describe('runFiltersToSearchParams', () => {
  it('writes only non-default filters and round-trips', () => {
    expect(runFiltersToSearchParams(DEFAULT_RUN_FILTERS).toString()).toBe('');
    const filters = { q: 'cor_1', status: 'waiting' as const, flowId: FLOW, test: true };
    const params = runFiltersToSearchParams(filters);
    expect(params.toString()).toBe(`q=cor_1&status=waiting&flow=${FLOW}&test=1`);
    expect(parseRunFilters(params)).toEqual(filters);
  });
});

describe('hasActiveRunFilters', () => {
  it('treats the test toggle as a view option, not a filter', () => {
    expect(hasActiveRunFilters({ ...DEFAULT_RUN_FILTERS, test: true })).toBe(false);
    expect(hasActiveRunFilters({ ...DEFAULT_RUN_FILTERS, q: 'x' })).toBe(true);
    expect(hasActiveRunFilters({ ...DEFAULT_RUN_FILTERS, flowId: FLOW })).toBe(true);
    expect(hasActiveRunFilters({ ...DEFAULT_RUN_FILTERS, status: 'completed' })).toBe(true);
  });
});

describe('run status tabs', () => {
  it('puts every run status under exactly one tab besides All', () => {
    for (const status of RUN_STATUSES) {
      const tabs = RUN_STATUS_TABS.filter((tab) => RUN_TAB_STATUSES[tab]?.includes(status));
      expect(tabs).toEqual([runStatusTab(status)]);
    }
  });

  it('lists queued runs under Running and every unsuccessful end under Failed', () => {
    expect(runStatusTab('queued')).toBe('running');
    expect(['failed', 'rejected', 'cancelled'].map((s) => runStatusTab(s as never))).toEqual([
      'failed',
      'failed',
      'failed',
    ]);
  });
});

describe('strict schemas', () => {
  it('refuses unknown values from a client instead of guessing', () => {
    expect(
      runListFiltersSchema.safeParse({ ...DEFAULT_RUN_FILTERS, status: 'queued' }).success,
    ).toBe(false);
    expect(runListFiltersSchema.safeParse({ ...DEFAULT_RUN_FILTERS, flowId: 'x' }).success).toBe(
      false,
    );
    expect(runListFiltersSchema.safeParse({ ...DEFAULT_RUN_FILTERS, extra: 1 }).success).toBe(
      false,
    );
  });

  it('bounds how many rows a request may load', () => {
    const ok = { filters: DEFAULT_RUN_FILTERS, limit: RUN_LIST_MAX };
    expect(runListRequestSchema.safeParse(ok).success).toBe(true);
    expect(runListRequestSchema.safeParse({ ...ok, limit: RUN_LIST_MAX + 1 }).success).toBe(false);
    expect(runListRequestSchema.safeParse({ ...ok, limit: 0 }).success).toBe(false);
  });

  it('accepts a (createdAt, run ID) cursor for older pages and refuses anything else (D-196)', () => {
    const ok = { filters: DEFAULT_RUN_FILTERS, limit: 60 };
    const cursor = { createdAt: '2026-12-05T10:00:00.000Z', id: 'run_01m94819sge3tv8asa25qskwpz' };
    expect(runListRequestSchema.safeParse({ ...ok, cursor }).success).toBe(true);
    expect(runListRequestSchema.safeParse({ ...ok, cursor: null }).success).toBe(true);
    expect(
      runListRequestSchema.safeParse({
        ...ok,
        cursor: { ...cursor, id: 'evt_01m94819sge3tv8asa25qskwpz' },
      }).success,
    ).toBe(false);
    expect(
      runListRequestSchema.safeParse({ ...ok, cursor: { ...cursor, createdAt: 'yesterday' } })
        .success,
    ).toBe(false);
  });
});
