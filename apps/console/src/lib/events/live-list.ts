// State of the live Events list (FR-26, CLAUDE.md UI rules, D-91): pages from the server, rows
// that arrive live (each flashes once, when it first appears), and rows held back while the pointer
// or keyboard focus is inside the table so nothing moves under the person reading it.

export interface ListRow {
  id: string;
  ts: string;
}

export interface ShownRow<T extends ListRow> {
  item: T;
  /** Arrived live: flashes once when it is first rendered. */
  fresh: boolean;
}

export interface ListPage<T extends ListRow> {
  items: T[];
  nextCursor: { ts: string; id: string } | null;
  remaining: number;
}

export interface ListState<T extends ListRow> {
  /** Shown rows, newest first. */
  rows: ShownRow<T>[];
  /** Arrived while the table was being read; shown on release, newest first. */
  held: ShownRow<T>[];
  nextCursor: { ts: string; id: string } | null;
  remaining: number;
}

export type ListAction<T extends ListRow> =
  | { type: 'reset'; page: ListPage<T> }
  | { type: 'more'; page: ListPage<T> }
  | { type: 'arrived'; items: T[]; hold: boolean }
  | { type: 'release' };

export function initialListState<T extends ListRow>(page: ListPage<T>): ListState<T> {
  return {
    rows: page.items.map((item) => ({ item, fresh: false })),
    held: [],
    nextCursor: page.nextCursor,
    remaining: page.remaining,
  };
}

/** Newest first by (ts, id), as the server orders them. */
function newestFirst<T extends ListRow>(a: ShownRow<T>, b: ShownRow<T>): number {
  if (a.item.ts !== b.item.ts) return a.item.ts < b.item.ts ? 1 : -1;
  return a.item.id < b.item.id ? 1 : a.item.id > b.item.id ? -1 : 0;
}

export function listReducer<T extends ListRow>(
  state: ListState<T>,
  action: ListAction<T>,
): ListState<T> {
  switch (action.type) {
    case 'reset':
      return initialListState(action.page);
    case 'more': {
      const seen = new Set(state.rows.map((row) => row.item.id));
      const added = action.page.items
        .filter((item) => !seen.has(item.id))
        .map((item) => ({ item, fresh: false }));
      return {
        ...state,
        rows: [...state.rows, ...added],
        nextCursor: action.page.nextCursor,
        remaining: action.page.remaining,
      };
    }
    case 'arrived': {
      const seen = new Set([...state.rows, ...state.held].map((row) => row.item.id));
      const added = action.items
        .filter((item) => !seen.has(item.id))
        .map((item) => ({ item, fresh: true }))
        .sort(newestFirst);
      if (added.length === 0) return state;
      if (action.hold) return { ...state, held: [...added, ...state.held].sort(newestFirst) };
      return { ...state, rows: [...added, ...state.rows] };
    }
    case 'release':
      if (state.held.length === 0) return state;
      return { ...state, rows: [...state.held, ...state.rows], held: [] };
  }
}

/** The newest row the list knows of (shown or held): live fetches ask for rows after it. */
export function newestKnown<T extends ListRow>(
  state: ListState<T>,
): { ts: string; id: string } | null {
  const top = state.held[0] ?? state.rows[0];
  return top ? { ts: top.item.ts, id: top.item.id } : null;
}
