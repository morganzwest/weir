// The Approvals inbox (T4.2, SPEC FR-81, prototype main-pages.md §7, CLAUDE.md UI rules, D-135):
// how live refetches merge into the list on screen, which item stays selected, and the list
// copy. Pure, so the client components and unit tests share it.

import { notificationAge } from '@weir/schemas';
import { formatFlowDuration, formatSpan } from '../runs/format';

export interface InboxRow<T extends { id: string }> {
  item: T;
  /** Arrived live: flashes once when it is first rendered. */
  fresh: boolean;
}

/**
 * Merges a refetched tab into the items on screen. A new item flashes once (never on the first
 * fetch or a tab switch, `replace`). While the list is being read (`hold`: pointer or focus inside
 * it) nothing moves: items stay where they are, updated in place even when they left the tab, and
 * new ones are added at the end; the list settles once reading stops.
 */
export function mergeInbox<T extends { id: string }>(
  shown: readonly InboxRow<T>[],
  fetched: readonly T[],
  hold: boolean,
  replace = false,
): InboxRow<T>[] {
  if (shown.length === 0 || replace) return fetched.map((item) => ({ item, fresh: false }));
  const shownIds = new Set(shown.map((row) => row.item.id));
  if (!hold) return fetched.map((item) => ({ item, fresh: !shownIds.has(item.id) }));
  const byId = new Map(fetched.map((item) => [item.id, item]));
  const rows: InboxRow<T>[] = shown.map((row) => ({
    item: byId.get(row.item.id) ?? row.item,
    fresh: false,
  }));
  for (const item of fetched) {
    if (!shownIds.has(item.id)) rows.push({ item, fresh: true });
  }
  return rows;
}

/**
 * The item to show in the detail: the current selection while it is listed, else the first item
 * (prototype: first item auto-selected; after a decision, the oldest remaining pending item).
 * `skip` is an item that must not be selected, such as the one just decided.
 */
export function nextSelection<T extends { id: string }>(
  items: readonly T[],
  current: string | null,
  skip?: string,
): string | null {
  const candidates = skip ? items.filter((item) => item.id !== skip) : items;
  if (current && current !== skip && candidates.some((item) => item.id === current)) {
    return current;
  }
  return candidates[0]?.id ?? null;
}

/**
 * The console's one relative time (D-194, D-203): the bell's compact form, `just now`, `40s ago`,
 * `12m ago`, `2h ago`, `3d ago`, on every list.
 */
export function formatAgo(iso: string, now: number): string {
  return notificationAge(iso, new Date(now));
}

/** The step's SLA (ISO duration) in words: `PT15M` -> `15 min`. */
export function slaText(sla: string): string {
  return formatFlowDuration(sla) ?? sla;
}

/** Pending card line 3: `Waiting 12 min · SLA 15 min`. */
export function pendingLine(item: { createdAt: string; sla: string }, now: number): string {
  const waited = Math.max(0, now - Date.parse(item.createdAt));
  const waiting = waited < 60_000 ? 'less than a minute' : formatSpan(waited);
  return `Waiting ${waiting} · SLA ${slaText(item.sla)}`;
}

/** Who decided, for people: the member, a member who has left, or the system (D-135). */
export function deciderName(item: { decidedByName: string | null; decidedByPerson: boolean }) {
  if (item.decidedByName) return item.decidedByName;
  return item.decidedByPerson ? 'Former member' : 'System';
}

/** Decided card line 3: `Tom Hughes · 1 h ago`. */
export function decidedLine(
  item: { decidedAt: string | null; decidedByName: string | null; decidedByPerson: boolean },
  now: number,
): string {
  const when = item.decidedAt ? formatAgo(item.decidedAt, now) : '';
  return [deciderName(item), when].filter(Boolean).join(' · ');
}
