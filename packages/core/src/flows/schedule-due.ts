// When a schedule trigger is due (FR-20, ADR 0010). Pure. The cron grammar is D-98's (`parseCron`)
// and the times come from cron-parser in the organisation's time zone, like the next times the New
// flow dialog shows, so the two agree on daylight saving changes: a time the spring change skips
// runs an hour later by the clock, and a time the autumn change repeats runs once.

import { parseCron } from '@weir/schemas';
import { CronExpressionParser } from 'cron-parser';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How far back to look for the latest missed time, nearest first. */
const LOOK_BACK_MS = [60 * MINUTE_MS, 2 * DAY_MS, 62 * DAY_MS] as const;

function utcOffset(timeZone: string, at: Date): string | undefined {
  return new Intl.DateTimeFormat('en-GB', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(at)
    .find((part) => part.type === 'timeZoneName')?.value;
}

/**
 * The schedule's times after `after`, oldest first. cron-parser misses the times the spring change
 * moved when it starts among them, so after a change it starts from just before it.
 */
function* timesAfter(cron: string, timeZone: string, after: Date): Generator<Date> {
  const earlier = new Date(after.getTime() - 61 * MINUTE_MS);
  const changed = utcOffset(timeZone, earlier) !== utcOffset(timeZone, after);
  const expression = CronExpressionParser.parse(cron, {
    currentDate: changed ? earlier : after,
    tz: timeZone,
  });
  for (;;) {
    const time = expression.next().toDate();
    if (time > after) yield time;
  }
}

function latestBetween(cron: string, timeZone: string, after: Date, until: Date): Date | null {
  let latest: Date | null = null;
  for (const time of timesAfter(cron, timeZone, after)) {
    if (time > until) break;
    latest = time;
  }
  return latest;
}

/**
 * The latest time of the schedule after `after` and not later than `now`, or null when none is due.
 * Earlier missed times are left out on purpose: they get one run together (ADR 0010). A schedule
 * that never comes (30 February) or can't be read is never due, as in the dialog.
 */
export function latestDueTime(cron: string, timeZone: string, after: Date, now: Date): Date | null {
  if (!parseCron(cron).ok || now <= after) return null;
  try {
    const first = timesAfter(cron, timeZone, after).next().value as Date;
    if (first > now) return null;
    // Only after downtime is there more than one. A frequent schedule is found in the last hour,
    // so a long gap does not walk through every missed minute.
    for (const span of LOOK_BACK_MS) {
      const from = new Date(now.getTime() - span);
      if (from <= first) break;
      const latest = latestBetween(cron, timeZone, from, now);
      if (latest) return latest;
    }
    return latestBetween(cron, timeZone, after, now);
  } catch {
    return null;
  }
}
