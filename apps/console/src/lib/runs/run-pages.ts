// The Runs list's pages (D-196): a live head (the newest page, refetched on every live tick) and
// older pages loaded by (created_at, id) cursor, which are snapshots refreshed only when a live
// message names one of their runs. Pure, so the merge and gap rules are unit-tested.

import type { RunCursor } from '@weir/schemas';

interface Row {
  id: string;
  createdAt: string;
  correlationId: string;
}

export interface OlderPage<T extends Row> {
  /** The cursor this page was loaded from (rows strictly older than it). */
  cursor: RunCursor;
  items: T[];
  remaining: number;
  nextCursor: RunCursor | null;
}

/** Newest first; a row in the head wins over the same row in an older snapshot. */
export function combineRunPages<T extends Row>(
  head: readonly T[],
  older: readonly OlderPage<T>[],
): T[] {
  const seen = new Set<string>();
  const rows: T[] = [];
  for (const item of [...head, ...older.flatMap((page) => page.items)]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    rows.push(item);
  }
  return rows;
}

/** -1, 0 or 1 as (createdAt, id) a sorts before, with or after b. */
function compare(a: RunCursor, b: RunCursor): number {
  const t = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  if (t !== 0) return Math.sign(t);
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * True when a full head no longer reaches the first older page: more runs arrived between two live
 * ticks than one page holds, so rows between them would be missing. The caller drops the older
 * pages and lets the person load them again.
 */
export function headLeavesGap<T extends Row>(
  head: readonly T[],
  pageSize: number,
  firstOlder: OlderPage<T> | undefined,
): boolean {
  if (!firstOlder || head.length < pageSize) return false;
  const last = head.at(-1);
  if (!last) return false;
  return compare({ createdAt: last.createdAt, id: last.id }, firstOlder.cursor) > 0;
}

/** Indexes of the older pages showing a run the live signal is about (by run ID or correlation). */
export function pagesShowing<T extends Row>(
  older: readonly OlderPage<T>[],
  signal: { subjectId: string | null; correlationId: string | null },
): number[] {
  const hits: number[] = [];
  older.forEach((page, index) => {
    if (
      page.items.some(
        (item) =>
          item.id === signal.subjectId ||
          (signal.correlationId !== null && item.correlationId === signal.correlationId),
      )
    ) {
      hits.push(index);
    }
  });
  return hits;
}
