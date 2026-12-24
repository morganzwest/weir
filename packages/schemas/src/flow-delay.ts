// Durations and delay expressions (SPEC §6.3 delay, FR-73, D-11, D-98).
// Accepted forms:
//   1. ISO 8601 durations with days, hours, minutes and seconds only: P3D, PT15M, P1DT2H;
//   2. shorthand `<n>s|m|h|d`, normalised to ISO on save: 15m -> PT15M;
//   3. `until {{ <template path> }} [+|- <duration>]`, the path resolving to YYYY-MM-DD (00:00 in
//      the organisation time zone) or a date-time with an offset.
// A day is 24 hours of elapsed time. The parser and resolver are pure; the caller injects `now`.

import { type DataPath, formatPath, lookupPath, type TemplateContext } from './flow-path';
import { readPlaceholder } from './flow-template';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** D-11: the longest delay, wait timeout or SLA, and the furthest `until` target. */
export const MAX_DURATION_DAYS = 365;
export const MAX_DURATION_MS = MAX_DURATION_DAYS * DAY;

export const DELAY_COPY = {
  pastTarget: 'Delay target is in the past; continuing.',
  invalidTarget: 'Delay target is not a valid date.',
  tooFar: `Delay target is more than ${MAX_DURATION_DAYS} days away.`,
} as const;

export interface Duration {
  readonly ms: number;
  /** Canonical ISO 8601 form, for example PT15M. */
  readonly iso: string;
}

export type DurationParse =
  | { readonly ok: true; readonly duration: Duration }
  | { readonly ok: false; readonly detail: string };

const ISO_DURATION = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
const SHORTHAND = /^(\d+)(s|m|h|d)$/;
const UNIT_MS = { s: SECOND, m: MINUTE, h: HOUR, d: DAY } as const;

const DURATION_HELP = 'use 15m, 2h, 3d or an ISO duration such as PT15M';

function isoOf(days: number, hours: number, minutes: number, seconds: number): string {
  let out = 'P';
  if (days > 0) out += `${days}D`;
  if (hours > 0 || minutes > 0 || seconds > 0) {
    out += 'T';
    if (hours > 0) out += `${hours}H`;
    if (minutes > 0) out += `${minutes}M`;
    if (seconds > 0) out += `${seconds}S`;
  }
  return out;
}

/**
 * Parses a duration in form 1 or 2. Zero, more than 365 days, weeks, months, years and
 * fractions are refused.
 */
export function parseDuration(source: string): DurationParse {
  const text = source.trim();
  if (text === '') return { ok: false, detail: `the duration is empty; ${DURATION_HELP}` };
  let days = 0;
  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  const short = SHORTHAND.exec(text);
  const iso = short ? null : ISO_DURATION.exec(text);
  if (short) {
    const amount = Number(short[1]);
    const unit = short[2] as keyof typeof UNIT_MS;
    if (unit === 'd') days = amount;
    else if (unit === 'h') hours = amount;
    else if (unit === 'm') minutes = amount;
    else seconds = amount;
  } else if (iso && text !== 'P' && !text.endsWith('T')) {
    days = Number(iso[1] ?? 0);
    hours = Number(iso[2] ?? 0);
    minutes = Number(iso[3] ?? 0);
    seconds = Number(iso[4] ?? 0);
  } else if (/^P.*[YW]|^P[^T]*\d+M/.test(text)) {
    return {
      ok: false,
      detail: 'use days, hours, minutes or seconds; years, months and weeks are not supported',
    };
  } else {
    return { ok: false, detail: `"${text}" is not a duration; ${DURATION_HELP}` };
  }
  const ms = days * DAY + hours * HOUR + minutes * MINUTE + seconds * SECOND;
  if (!Number.isSafeInteger(ms) || ms > MAX_DURATION_MS) {
    return { ok: false, detail: `the longest duration is ${MAX_DURATION_DAYS} days` };
  }
  if (ms === 0) return { ok: false, detail: 'the duration must be longer than zero' };
  return {
    ok: true,
    duration: {
      ms,
      // Shorthand keeps its unit (36h -> PT36H); an ISO input is kept as written.
      iso: short ? isoOf(days, hours, minutes, seconds) : text,
    },
  };
}

/** Normalises a valid duration to ISO (15m -> PT15M); returns the input unchanged if invalid. */
export function normaliseDuration(source: string): string {
  const parsed = parseDuration(source);
  return parsed.ok ? parsed.duration.iso : source;
}

export type DelayExpression =
  | { readonly kind: 'duration'; readonly duration: Duration }
  | {
      readonly kind: 'until';
      readonly path: DataPath;
      /** Signed offset added to the target, in milliseconds. */
      readonly offsetMs: number;
      /** Canonical text, for example `until {{ steps["Enrich booking"].arrival }} - P3D`. */
      readonly canonical: string;
    };

export type DelayParse =
  | { readonly ok: true; readonly delay: DelayExpression }
  | { readonly ok: false; readonly detail: string };

const UNTIL = /^until\s+/;

/** Parses a delay expression (D-11 forms 1 to 3). */
export function parseDelay(source: string): DelayParse {
  const text = source.trim();
  const until = UNTIL.exec(text);
  if (!until) {
    if (/^until\b/i.test(text)) {
      return {
        ok: false,
        detail: 'write until {{ path }}, for example until {{ event.data.arrival }} - 3d',
      };
    }
    const parsed = parseDuration(text);
    return parsed.ok
      ? { ok: true, delay: { kind: 'duration', duration: parsed.duration } }
      : parsed;
  }
  let index = until[0].length;
  if (!text.startsWith('{{', index)) {
    return {
      ok: false,
      detail: 'put the date path in {{ }}, for example until {{ event.data.arrival }} - 3d',
    };
  }
  const placeholder = readPlaceholder(text, index);
  if (!placeholder.ok) return placeholder;
  const path = placeholder.path;
  index = placeholder.end;
  const rest = text.slice(index).trim();
  let offsetMs = 0;
  let offsetText = '';
  if (rest !== '') {
    const sign = rest[0];
    if (sign !== '+' && sign !== '-') {
      return { ok: false, detail: `expected + or - after the date, not "${rest}"` };
    }
    const offset = parseDuration(rest.slice(1));
    if (!offset.ok) return offset;
    offsetMs = sign === '-' ? -offset.duration.ms : offset.duration.ms;
    offsetText = ` ${sign} ${offset.duration.iso}`;
  }
  return {
    ok: true,
    delay: {
      kind: 'until',
      path,
      offsetMs,
      canonical: `until {{ ${formatPath(path)} }}${offsetText}`,
    },
  };
}

/** Normalises a valid delay expression for storage (shorthand to ISO); invalid input unchanged. */
export function normaliseDelay(source: string): string {
  const parsed = parseDelay(source);
  if (!parsed.ok) return source;
  return parsed.delay.kind === 'duration' ? parsed.delay.duration.iso : parsed.delay.canonical;
}

export type DelayResolution =
  | {
      readonly ok: true;
      /** ISO 8601 UTC instant the step should wake at (never earlier than `now`). */
      readonly until: string;
      /** The target was already in the past: continue now and log `DELAY_COPY.pastTarget`. */
      readonly past: boolean;
    }
  | { readonly ok: false; readonly error: string };

export interface ResolveDelayOptions {
  readonly now: Date;
  /** IANA time zone of the organisation, used for date-only targets. */
  readonly timeZone: string;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-](\d{2}):(\d{2}))$/;

const daysInMonth = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();

function validDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

/** Milliseconds the zone is ahead of UTC at `instant`. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - (instant - (((instant % SECOND) + SECOND) % SECOND));
}

/**
 * The first instant of a calendar day in a time zone. Where midnight does not exist (a daylight
 * saving gap) this is the first instant after the gap; where it occurs twice, the earlier one.
 */
export function startOfDayInZone(year: number, month: number, day: number, timeZone: string): Date {
  const local = Date.UTC(year, month - 1, day);
  const candidates = [
    local - zoneOffsetMs(local - DAY, timeZone),
    local - zoneOffsetMs(local, timeZone),
    local - zoneOffsetMs(local + DAY, timeZone),
  ];
  const sameDay = candidates
    .filter((instant) => {
      const shifted = new Date(instant + zoneOffsetMs(instant, timeZone));
      return (
        shifted.getUTCFullYear() === year &&
        shifted.getUTCMonth() === month - 1 &&
        shifted.getUTCDate() === day
      );
    })
    .sort((a, b) => a - b);
  return new Date(sameDay[0] ?? candidates[1] ?? local);
}

/** Parses a delay target value: `YYYY-MM-DD` or a date-time with offset. Null when invalid. */
export function parseDelayTarget(value: unknown, timeZone: string): Date | null {
  if (typeof value !== 'string') return null;
  const dateOnly = DATE_ONLY.exec(value);
  if (dateOnly) {
    const [year, month, day] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    return validDate(year, month, day) ? startOfDayInZone(year, month, day, timeZone) : null;
  }
  const m = DATE_TIME.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute] = [1, 2, 3, 4, 5].map((i) => Number(m[i])) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const second = Number(m[6] ?? 0);
  if (!validDate(year, month, day) || hour > 23 || minute > 59 || second > 59) return null;
  if (m[8] !== 'Z' && (Number(m[9]) > 23 || Number(m[10]) > 59)) return null;
  const instant = Date.parse(value);
  return Number.isNaN(instant) ? null : new Date(instant);
}

/**
 * Works out when a delay step wakes. Durations count from `now`. `until` targets that are
 * missing or unreadable fail the step without retry (D-11); past targets continue at once.
 */
export function resolveDelay(
  delay: DelayExpression,
  context: TemplateContext,
  options: ResolveDelayOptions,
): DelayResolution {
  const now = options.now.getTime();
  if (delay.kind === 'duration') {
    return { ok: true, until: new Date(now + delay.duration.ms).toISOString(), past: false };
  }
  const lookup = lookupPath(delay.path, context);
  const target = lookup.found ? parseDelayTarget(lookup.value, options.timeZone) : null;
  if (!target) return { ok: false, error: DELAY_COPY.invalidTarget };
  const at = target.getTime() + delay.offsetMs;
  if (at > now + MAX_DURATION_MS) return { ok: false, error: DELAY_COPY.tooFar };
  if (at <= now) return { ok: true, until: options.now.toISOString(), past: true };
  return { ok: true, until: new Date(at).toISOString(), past: false };
}
