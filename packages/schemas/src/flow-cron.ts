// Cron expressions for schedule triggers (SPEC §6.3 `trigger.cron`, §7.3 `schedule.tick`).
// Five numeric fields: minute hour day-of-month month day-of-week. Each field is `*`, a number,
// a range `a-b`, any of those with a step `/n`, or a comma-separated list of them (D-98).

export const CRON_FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
] as const;

/** Prototype copy (build-pages §3.6 #3). */
export const CRON_FIELD_COUNT_MESSAGE = 'The cron expression needs 5 fields.';

export type CronParse = { readonly ok: true } | { readonly ok: false; readonly detail: string };

const PART = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/;

function checkField(text: string, field: (typeof CRON_FIELDS)[number]): string | null {
  for (const item of text.split(',')) {
    const m = PART.exec(item);
    if (!m) return `the ${field.name} field "${text}" can't be read`;
    const [, base, step] = m;
    if (step !== undefined && (Number(step) < 1 || Number(step) > field.max)) {
      return `the ${field.name} step must be 1 to ${field.max}`;
    }
    if (base !== '*') {
      const [from, to = from] = (base as string).split('-').map(Number) as [number, number?];
      if (from < field.min || (to as number) > field.max || from > (to as number)) {
        return `the ${field.name} must be ${field.min} to ${field.max}`;
      }
    }
  }
  return null;
}

/** Validates a five-field cron expression. */
export function parseCron(source: string): CronParse {
  const fields = source
    .trim()
    .split(/\s+/)
    .filter((f) => f !== '');
  if (fields.length !== CRON_FIELDS.length) return { ok: false, detail: CRON_FIELD_COUNT_MESSAGE };
  for (const [i, field] of CRON_FIELDS.entries()) {
    const problem = checkField(fields[i] as string, field);
    if (problem) return { ok: false, detail: `${problem[0]?.toUpperCase()}${problem.slice(1)}.` };
  }
  return { ok: true };
}
