// Formats used by the Events page (prototype main-pages.md §0 "Formats", CONVENTIONS §10.3, NFR-09:
// times in the organisation's time zone, numbers in en-GB).

import { EVENT_COUNT_CAP, EVENT_PAGE_SIZE } from '@weir/schemas';

const timeFormats = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();
const numbers = new Intl.NumberFormat('en-GB');

function cached(
  cache: Map<string, Intl.DateTimeFormat>,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  let format = cache.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', { ...options, timeZone, hourCycle: 'h23' });
    cache.set(timeZone, format);
  }
  return format;
}

/** `HH:mm:ss` (tables). */
export function formatTime(iso: string, timeZone: string): string {
  return cached(timeFormats, timeZone, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(iso));
}

/** `5 Dec 2026, 14:03:22`. */
export function formatDateTime(iso: string, timeZone: string): string {
  const parts = cached(dateTimeFormats, timeZone, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(iso));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '';
  return `${part('day')} ${part('month')} ${part('year')}, ${part('hour')}:${part('minute')}:${part('second')}`;
}

export function formatNumber(n: number): string {
  return numbers.format(n);
}

/** `1 event`, `3 events`. */
export function plural(n: number, word: string): string {
  return `${numbers.format(n)} ${word}${n === 1 ? '' : 's'}`;
}

/** A count from a capped query: above the cap it reads "10,000+". */
export function formatCount(n: number): string {
  return n > EVENT_COUNT_CAP ? `${numbers.format(EVENT_COUNT_CAP)}+` : numbers.format(n);
}

/** "Load {min(100, remaining)} more of {remaining}". */
export function loadMoreLabel(remaining: number): string {
  return `Load ${numbers.format(Math.min(EVENT_PAGE_SIZE, remaining))} more of ${formatCount(remaining)}`;
}

/** Size of the payload as the UTF-8 bytes of its JSON. */
export function payloadBytes(data: unknown): number {
  return new TextEncoder().encode(JSON.stringify(data)).length;
}

/** Toast text after an accepted send or replay: "{id} triggered {n run(s)}.". */
export function runsTriggered(id: string, runCount: number): string {
  return `${id} triggered ${plural(runCount, 'run')}.`;
}
