// Overview copy and arithmetic (T6.4, prototype main-pages.md §1, D-69, D-146; the dashboard's
// own rules are in dashboard.ts, D-312). Pure, so the
// dashboard's numbers are unit tested apart from the page.

import { notificationAge } from '@weir/schemas';

/**
 * The shell's one compact relative time (prototype fmtAgo): 'just now' under 5 s, then '12s ago',
 * '4m ago', '2h ago', '3d ago'. The same format as the notifications bell, so the Overview and
 * the bell never disagree.
 */
export function formatAgoShort(iso: string, now: number): string {
  return notificationAge(iso, new Date(now));
}

/** Y axis top: the peak rounded up to a multiple of 4, at least 4 (prototype). */
export function chartMax(peak: number): number {
  return Math.ceil(Math.max(4, peak) / 4) * 4;
}
