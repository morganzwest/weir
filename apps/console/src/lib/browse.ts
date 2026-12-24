// Browsing a long list of connected things (D-341): Settings > Integrations and Developers >
// Connections can each hold dozens of items. Pure, so the toolbar, the rows and the tests share
// one rule:
// - every item has a health (needs attention, not tested, active, paused) and a kind (HubSpot,
//   Microsoft Teams, an MCP server, ...);
// - search matches every word of the query, in any order, ignoring case and accents, against the
//   item's own words (name, address, account, tool names);
// - the counts beside each filter are faceted: a status count follows the search and the type
//   filter, a type count follows the search and the status filter;
// - "Needs attention first" is the default order, so what is broken is never lost below the fold;
// - the filters live in the address (`?q=&status=&type=&sort=`) so a filtered list can be shared.

export const HEALTHS = ['attention', 'untested', 'active', 'paused'] as const;
export type Health = (typeof HEALTHS)[number];

export const HEALTH_LABEL: Record<Health, string> = {
  attention: 'Needs attention',
  untested: 'Not tested',
  active: 'Active',
  paused: 'Paused',
};

export const BROWSE_SORTS = ['attention', 'name', 'recent'] as const;
export type BrowseSort = (typeof BROWSE_SORTS)[number];

export const SORT_LABEL: Record<BrowseSort, string> = {
  attention: 'Needs attention first',
  name: 'Name A to Z',
  recent: 'Recently active',
};

export interface BrowseState {
  q: string;
  health: Health | 'all';
  kind: string;
  sort: BrowseSort;
}

export const DEFAULT_BROWSE: BrowseState = { q: '', health: 'all', kind: 'all', sort: 'attention' };

export interface BrowseEntry {
  id: string;
  kind: string;
  name: string;
  health: Health;
  /** Words search looks at besides the name: address, account, tool names, ... */
  text: readonly string[];
  /** Last time the item did something (synced, delivered, was called), ISO, or null. */
  activeAt: string | null;
}

const fold = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** The words of a query, folded; empty for a blank query. */
function queryWords(q: string): string[] {
  return fold(q).split(/\s+/).filter(Boolean);
}

/** Whether every word of the query appears in the entry's name or text. */
export function matchesQuery(entry: Pick<BrowseEntry, 'name' | 'text'>, q: string): boolean {
  const words = queryWords(q);
  if (words.length === 0) return true;
  const haystack = fold([entry.name, ...entry.text].join('\n'));
  return words.every((word) => haystack.includes(word));
}

/** Whether a piece of text (a tool name, say) matches every word of the query. */
export function textMatches(values: readonly string[], q: string): boolean {
  return matchesQuery({ name: '', text: values }, q);
}

const HEALTH_ORDER: Record<Health, number> = { attention: 0, untested: 1, active: 2, paused: 3 };
const byName = (a: BrowseEntry, b: BrowseEntry) =>
  a.name.localeCompare(b.name, 'en-GB', { sensitivity: 'base' }) || a.id.localeCompare(b.id);

function compare(sort: BrowseSort) {
  if (sort === 'name') return byName;
  if (sort === 'recent') {
    return (a: BrowseEntry, b: BrowseEntry) => {
      if (a.activeAt === b.activeAt) return byName(a, b);
      if (a.activeAt === null) return 1;
      if (b.activeAt === null) return -1;
      return b.activeAt.localeCompare(a.activeAt) || byName(a, b);
    };
  }
  return (a: BrowseEntry, b: BrowseEntry) =>
    HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] || byName(a, b);
}

export interface BrowseResult {
  /** The entries that pass every filter, in the chosen order. */
  shown: BrowseEntry[];
  /** Per status: entries that pass the search and the type filter. `all` is their total. */
  healthCounts: Record<Health | 'all', number>;
  /** Per kind: entries that pass the search and the status filter. `all` is their total. */
  kindCounts: Record<string, number>;
}

export function browse(entries: readonly BrowseEntry[], state: BrowseState): BrowseResult {
  const found = entries.filter((entry) => matchesQuery(entry, state.q));
  const ofKind = found.filter((entry) => state.kind === 'all' || entry.kind === state.kind);
  const ofHealth = found.filter((entry) => state.health === 'all' || entry.health === state.health);

  const healthCounts = { all: ofKind.length, attention: 0, untested: 0, active: 0, paused: 0 };
  for (const entry of ofKind) healthCounts[entry.health] += 1;
  const kindCounts: Record<string, number> = { all: ofHealth.length };
  for (const entry of ofHealth) kindCounts[entry.kind] = (kindCounts[entry.kind] ?? 0) + 1;

  const shown = ofKind
    .filter((entry) => state.health === 'all' || entry.health === state.health)
    .sort(compare(state.sort));
  return { shown, healthCounts, kindCounts };
}

/** Whether any filter narrows the list (so an empty result means "nothing matches"). */
export const isFiltering = (state: BrowseState) =>
  state.q.trim() !== '' || state.health !== 'all' || state.kind !== 'all';

/**
 * Which rows start open. A short list opens whole; a long one opens only what needs attention, so
 * a page of forty rows reads as forty lines and the broken ones are already showing their error.
 */
export function initiallyOpen(entries: readonly BrowseEntry[], openAllUpTo = 3): Set<string> {
  if (entries.length <= openAllUpTo) return new Set(entries.map((entry) => entry.id));
  return new Set(entries.filter((entry) => entry.health === 'attention').map((e) => e.id));
}

type Query = URLSearchParams | Record<string, string | string[] | undefined>;
const read = (query: Query, key: string): string | undefined => {
  if (query instanceof URLSearchParams) return query.get(key) ?? undefined;
  const value = query[key];
  return Array.isArray(value) ? value[0] : value;
};

/** The browse state in an address; unknown values fall back to the defaults. */
export function parseBrowse(query: Query, kinds: readonly string[] = []): BrowseState {
  const health = read(query, 'status');
  const kind = read(query, 'type');
  const sort = read(query, 'sort');
  return {
    q: (read(query, 'q') ?? '').slice(0, 200),
    health: (HEALTHS as readonly string[]).includes(health ?? '') ? (health as Health) : 'all',
    kind: kind && kinds.includes(kind) ? kind : 'all',
    sort: (BROWSE_SORTS as readonly string[]).includes(sort ?? '')
      ? (sort as BrowseSort)
      : 'attention',
  };
}

/** Writes the browse state into a query, leaving its other parameters alone; defaults are left out. */
export function writeBrowse(query: URLSearchParams, state: BrowseState): URLSearchParams {
  const next = new URLSearchParams(query);
  const set = (key: string, value: string, fallback: string) => {
    if (value === fallback) next.delete(key);
    else next.set(key, value);
  };
  set('q', state.q.trim(), '');
  set('status', state.health, 'all');
  set('type', state.kind, 'all');
  set('sort', state.sort, 'attention');
  return next;
}
