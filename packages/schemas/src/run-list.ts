// Runs page filters, limits and URL parameters (SPEC FR-74, CONVENTIONS §6 and §9, prototype
// main-pages.md §5, Appendix A mon#8, D-105). Shared by the console (URL search params, server
// actions) and core (the list query). Filters live in the URL so a filtered view can be shared;
// the page parses them leniently (an invalid value falls back to its default) while server actions
// parse them strictly.

import { z } from 'zod';
import { typeIdString } from './event';
import type { RunStatus } from './runs';

/** Status tabs, in the prototype's order. */
export const RUN_STATUS_TABS = ['all', 'running', 'waiting', 'completed', 'failed'] as const;
export type RunStatusTab = (typeof RUN_STATUS_TABS)[number];

/**
 * The run statuses each tab covers (null: every status). Queued runs sit under Running with their
 * own badge (Appendix A mon#8); Failed covers every unsuccessful end (prototype).
 */
export const RUN_TAB_STATUSES: Readonly<Record<RunStatusTab, readonly RunStatus[] | null>> = {
  all: null,
  running: ['queued', 'running'],
  waiting: ['waiting'],
  completed: ['completed'],
  failed: ['failed', 'rejected', 'cancelled'],
};

export const RUN_TAB_LABELS: Readonly<Record<RunStatusTab, string>> = {
  all: 'All',
  running: 'Running',
  waiting: 'Waiting',
  completed: 'Completed',
  failed: 'Failed',
};

/** Rows per page and per "Load more" (prototype: 60). */
export const RUN_PAGE_SIZE = 60;

/** The most rows one list request returns (older rows page by cursor, D-196). */
export const RUN_LIST_MAX = 600;

/** Counts above this read "10,000+" (the same cap as the Events page, D-93). */
export const RUN_COUNT_CAP = 10_000;

/** Longest search the list accepts. */
export const RUN_SEARCH_MAX_LENGTH = 200;

/** Ledger entries the Run page's "Ledger entries" card shows (prototype: last 12). */
export const RUN_LEDGER_LIMIT = 12;

/** Flows offered in the Flow filter. */
export const RUN_FLOW_OPTIONS_MAX = 1_000;

export interface RunListFilters {
  /** Case-insensitive search across run ID, correlation ID and the trigger event's payload. */
  q: string;
  status: RunStatusTab;
  flowId: string | null;
  /** "Include test runs" (FR-67): off by default. */
  test: boolean;
}

export const DEFAULT_RUN_FILTERS: RunListFilters = Object.freeze({
  q: '',
  status: 'all',
  flowId: null,
  test: false,
});

const flowIdSchema = typeIdString('flw');

/** Strict filters for server actions: anything unexpected is refused. */
export const runListFiltersSchema = z.strictObject({
  q: z.string().trim().max(RUN_SEARCH_MAX_LENGTH),
  status: z.enum(RUN_STATUS_TABS),
  flowId: flowIdSchema.nullable(),
  test: z.boolean(),
});

/** Where a page of the list starts: rows strictly older than this (created_at, id), D-196. */
export const runCursorSchema = z.strictObject({
  createdAt: z.iso.datetime({ offset: true }),
  id: typeIdString('run'),
});
export type RunCursor = z.infer<typeof runCursorSchema>;

/**
 * A list request: the filters, how many matching rows to load and, for an older page, the cursor
 * of the last row already shown (D-196). No cursor means the newest rows.
 */
export const runListRequestSchema = z.strictObject({
  filters: runListFiltersSchema,
  limit: z.number().int().min(1).max(RUN_LIST_MAX),
  cursor: runCursorSchema.nullish(),
});
export type RunListRequest = z.infer<typeof runListRequestSchema>;

/** URL parameter names. */
export const RUN_FILTER_PARAMS = {
  q: 'q',
  status: 'status',
  flowId: 'flow',
  test: 'test',
} as const;

/** Run page URL parameter that selects a step of the timeline. */
export const RUN_STEP_PARAM = 'step';

type ParamSource =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

function readParam(source: ParamSource, name: string): string | null {
  if (typeof source.get === 'function') {
    return (source as { get(name: string): string | null }).get(name);
  }
  const value = (source as Record<string, string | string[] | undefined>)[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

const isStatusTab = (value: string): value is RunStatusTab =>
  (RUN_STATUS_TABS as readonly string[]).includes(value);

/**
 * Filters from URL search params (a URLSearchParams or the record Next.js passes to pages). Each
 * invalid value falls back to its default, so a hand-edited or outdated link still opens the page.
 */
export function parseRunFilters(source: ParamSource): RunListFilters {
  const q = (readParam(source, RUN_FILTER_PARAMS.q) ?? '')
    .trim()
    .slice(0, RUN_SEARCH_MAX_LENGTH)
    .trim();
  const status = readParam(source, RUN_FILTER_PARAMS.status) ?? '';
  const flow = readParam(source, RUN_FILTER_PARAMS.flowId) ?? '';
  const test = readParam(source, RUN_FILTER_PARAMS.test);
  return {
    q,
    status: isStatusTab(status) ? status : 'all',
    flowId: flowIdSchema.safeParse(flow).success ? flow : null,
    test: test === '1' || test === 'true',
  };
}

/** The non-default filters as URL search params, in a stable order. */
export function runFiltersToSearchParams(filters: RunListFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.q) params.set(RUN_FILTER_PARAMS.q, filters.q);
  if (filters.status !== 'all') params.set(RUN_FILTER_PARAMS.status, filters.status);
  if (filters.flowId) params.set(RUN_FILTER_PARAMS.flowId, filters.flowId);
  if (filters.test) params.set(RUN_FILTER_PARAMS.test, '1');
  return params;
}

/** True when the search, the flow filter or a status tab narrows the list. */
export function hasActiveRunFilters(filters: RunListFilters): boolean {
  return filters.q !== '' || filters.flowId !== null || filters.status !== 'all';
}

/** The tab a run of this status is counted under (besides All). */
export function runStatusTab(status: RunStatus): Exclude<RunStatusTab, 'all'> {
  for (const tab of RUN_STATUS_TABS) {
    if (tab !== 'all' && RUN_TAB_STATUSES[tab]?.includes(status)) return tab;
  }
  return 'failed';
}
