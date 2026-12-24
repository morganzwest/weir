// Times on 24-hour lists (Recent calls, agent Activity, D-190): `HH:mm:ss` for today in the
// organisation's time zone, `Yesterday, HH:mm` and `d MMM, HH:mm` for earlier rows, so a row from
// late yesterday never reads as today. The full timestamp goes in the title attribute.

const dayKeys = new Map<string, Intl.DateTimeFormat>();
const shortFormats = new Map<string, Intl.DateTimeFormat>();

function dayKey(date: Date, timeZone: string): string {
  let format = dayKeys.get(timeZone);
  if (!format) {
    // en-CA gives YYYY-MM-DD.
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayKeys.set(timeZone, format);
  }
  return format.format(date);
}

/** The calendar day before `key` (YYYY-MM-DD), independent of time zone and DST. */
function previousDay(key: string): string {
  const [y, m, d] = key.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

function parts(date: Date, timeZone: string) {
  let format = shortFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    shortFormats.set(timeZone, format);
  }
  const all = format.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    all.find((p) => p.type === type)?.value ?? '';
  return {
    day: part('day'),
    month: part('month'),
    hm: `${part('hour')}:${part('minute')}`,
    hms: `${part('hour')}:${part('minute')}:${part('second')}`,
  };
}

/** `14:03:22` today, `Yesterday, 23:19` and `3 Dec, 09:12` before that. */
export function formatRecentTime(iso: string, timeZone: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const p = parts(date, timeZone);
  const key = dayKey(date, timeZone);
  const today = dayKey(now, timeZone);
  if (key === today) return p.hms;
  if (key === previousDay(today)) return `Yesterday, ${p.hm}`;
  return `${p.day} ${p.month}, ${p.hm}`;
}
