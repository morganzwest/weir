// Events page filters, cursor and limits (SPEC FR-26, CONVENTIONS §6 and §9, prototype
// main-pages.md §4). Shared by the console (URL search params, server actions) and core (the list
// query). Filters live in the URL so a filtered view can be shared; the page parses them leniently
// (an invalid value falls back to its default) while server actions parse them strictly.

import { z } from 'zod';
import { EVENT_NAME_PATTERN, type EventSourceKind, eventNameSchema, typeIdString } from './event';

/** Source groups of the Source filter, in the prototype's order, with the kinds each covers. */
export const EVENT_SOURCE_GROUPS = {
  all: { label: 'All sources', kinds: null },
  agent: { label: 'Agents', kinds: ['agent'] },
  flow: { label: 'Flows', kinds: ['flow'] },
  inbound: { label: 'Webhooks and channels', kinds: ['webhook', 'channel'] },
  schedule: { label: 'Schedules', kinds: ['schedule'] },
  people: { label: 'People and API', kinds: ['human', 'api', 'mcp'] },
} as const satisfies Record<string, { label: string; kinds: readonly EventSourceKind[] | null }>;
export type EventSourceGroup = keyof typeof EVENT_SOURCE_GROUPS;
const SOURCE_GROUP_KEYS = Object.keys(EVENT_SOURCE_GROUPS) as [
  EventSourceGroup,
  ...EventSourceGroup[],
];

/** Status tabs: All, Accepted, Blocked. */
export const EVENT_STATUS_FILTERS = ['all', 'accepted', 'blocked'] as const;
export type EventStatusFilter = (typeof EVENT_STATUS_FILTERS)[number];

/** Longest search the list accepts. */
export const EVENT_SEARCH_MAX_LENGTH = 200;

/** Rows per page and per "Load more" (prototype: 100). */
export const EVENT_PAGE_SIZE = 100;

/**
 * Counts above this are shown as "10,000+": counting stops there so a busy workspace never pays
 * for an exact count of millions of rows on every page view.
 */
export const EVENT_COUNT_CAP = 10_000;

/** Distinct event names offered in the Event name filter and the send dialog's datalist. */
export const EVENT_NAMES_MAX = 500;

export interface EventListFilters {
  /** Case-insensitive search across ID, name, correlation ID, payload and block reason. */
  q: string;
  source: EventSourceGroup;
  name: string | null;
  status: EventStatusFilter;
}

export const DEFAULT_EVENT_FILTERS: EventListFilters = Object.freeze({
  q: '',
  source: 'all',
  name: null,
  status: 'all',
});

/** Strict filters for server actions: anything unexpected is refused. */
export const eventListFiltersSchema = z.strictObject({
  q: z.string().trim().max(EVENT_SEARCH_MAX_LENGTH),
  source: z.enum(SOURCE_GROUP_KEYS),
  name: eventNameSchema.nullable(),
  status: z.enum(EVENT_STATUS_FILTERS),
});

/** Position in the newest-first list: rows strictly after it, by `(ts, id)` (CONVENTIONS §6). */
export const eventCursorSchema = z.strictObject({
  ts: z.iso.datetime(),
  id: typeIdString('evt'),
});
export type EventCursor = z.infer<typeof eventCursorSchema>;

/** URL parameter names, in the order they are written. */
export const EVENT_FILTER_PARAMS = ['q', 'source', 'name', 'status'] as const;

/** URL parameter that opens the event sheet for an event ID. */
export const EVENT_SHEET_PARAM = 'event';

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

const isSourceGroup = (value: string): value is EventSourceGroup =>
  Object.hasOwn(EVENT_SOURCE_GROUPS, value);
const isStatusFilter = (value: string): value is EventStatusFilter =>
  (EVENT_STATUS_FILTERS as readonly string[]).includes(value);

/**
 * Filters from URL search params (a URLSearchParams or the record Next.js passes to pages). Each
 * invalid value falls back to its default, so a hand-edited or outdated link still opens the page.
 */
export function parseEventFilters(source: ParamSource): EventListFilters {
  const q = (readParam(source, 'q') ?? '').trim().slice(0, EVENT_SEARCH_MAX_LENGTH).trim();
  const group = readParam(source, 'source') ?? '';
  const name = readParam(source, 'name') ?? '';
  const status = readParam(source, 'status') ?? '';
  return {
    q,
    source: isSourceGroup(group) ? group : 'all',
    name: eventNameSchema.safeParse(name).success && EVENT_NAME_PATTERN.test(name) ? name : null,
    status: isStatusFilter(status) ? status : 'all',
  };
}

/** The non-default filters as URL search params, in a stable order. */
export function eventFiltersToSearchParams(filters: EventListFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.source !== 'all') params.set('source', filters.source);
  if (filters.name) params.set('name', filters.name);
  if (filters.status !== 'all') params.set('status', filters.status);
  return params;
}

export function hasActiveFilters(filters: EventListFilters): boolean {
  return (
    filters.q !== '' ||
    filters.source !== 'all' ||
    filters.name !== null ||
    filters.status !== 'all'
  );
}

/** The source kinds a group covers; null for "All sources". */
export function sourceKindsFor(group: EventSourceGroup): readonly EventSourceKind[] | null {
  return EVENT_SOURCE_GROUPS[group].kinds;
}

/** A LIKE pattern matching `text` anywhere, with `%`, `_` and `\` taken literally (escape `\`). */
export function likeContains(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}
