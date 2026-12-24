// The live Runs table (FR-74, CLAUDE.md UI rules, D-105). The list is refetched whole (the newest
// rows up to what was loaded) whenever a run changes; this merges each result into what is on
// screen so that a row that first appears flashes once, rows update in place, and while the pointer
// or keyboard focus is inside the table nothing is inserted or removed above or between the rows
// being read. Rows that only extend the list at the bottom ("Load more") appear at once.

export interface ShownRun<T extends { id: string }> {
  item: T;
  /** Arrived live: flashes once when it is first rendered. */
  fresh: boolean;
}

export interface MergedRuns<T extends { id: string }> {
  rows: ShownRun<T>[];
  /** Rows waiting to be shown until the table is no longer being read. */
  held: number;
}

/**
 * Merges a newest-first `fetched` list into the `shown` rows. `hold` is true while the table is
 * being read. The first fetch (nothing shown yet) never flashes.
 */
export function mergeRuns<T extends { id: string }>(
  shown: readonly ShownRun<T>[],
  fetched: readonly T[],
  hold: boolean,
): MergedRuns<T> {
  if (shown.length === 0) {
    return { rows: fetched.map((item) => ({ item, fresh: false })), held: 0 };
  }
  const shownIds = new Set(shown.map((row) => row.item.id));
  // Rows after the last row on screen only extend the list (older runs, "Load more").
  let lastShown = -1;
  fetched.forEach((item, index) => {
    if (shownIds.has(item.id)) lastShown = index;
  });
  const isTail = (index: number) => index > lastShown;

  if (!hold) {
    return {
      rows: fetched.map((item, index) => ({
        item,
        fresh: !shownIds.has(item.id) && !isTail(index),
      })),
      held: 0,
    };
  }

  // Reading: keep every row on screen where it is (updated in place, even if it no longer
  // matches), add tail rows, and hold back everything else.
  const byId = new Map(fetched.map((item) => [item.id, item]));
  const rows: ShownRun<T>[] = shown.map((row) => ({
    item: byId.get(row.item.id) ?? row.item,
    fresh: false,
  }));
  let held = 0;
  fetched.forEach((item, index) => {
    if (shownIds.has(item.id)) return;
    if (isTail(index)) rows.push({ item, fresh: false });
    else held += 1;
  });
  return { rows, held };
}
