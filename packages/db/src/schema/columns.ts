// Shared column helpers for the Drizzle schema.

import { sql } from 'drizzle-orm';
import { check, customType } from 'drizzle-orm/pg-core';
import { type IdPrefix, typeIdPattern } from '../ids';

/** `check (<column> ~ '<TypeID pattern>')` for a TypeID column (SPEC §6.1). */
export const typeIdCheck = (name: string, column: string, prefix: IdPrefix) =>
  check(name, sql.raw(`"${column}" ~ '${typeIdPattern(prefix)}'`));

// `2026-12-05 10:00:00.123456+00` (Postgres text output under TimeZone=UTC) or any ISO 8601 form.
const PG_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * Normalises a `timestamptz` value read from Postgres to ISO 8601 UTC with millisecond precision
 * and a `Z` suffix (D-58), for example `2026-12-05T10:00:00.123Z`.
 */
export function toIsoUtc(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  const match = PG_TIMESTAMP.exec(value);
  if (!match) throw new RangeError('Not a timestamp.');
  const [, date, clock = '', zone = 'Z'] = match;
  // Date parsing is only specified for millisecond fractions.
  const [hms, fraction = ''] = clock.split('.');
  const millis = fraction.padEnd(3, '0').slice(0, 3);
  let offset = zone;
  if (zone !== 'Z') {
    const digits = zone.slice(1).replace(':', '');
    offset = `${zone.charAt(0)}${digits.slice(0, 2)}:${digits.slice(2) || '00'}`;
  }
  const parsed = new Date(`${date}T${hms}.${millis}${offset}`);
  if (Number.isNaN(parsed.getTime())) throw new RangeError('Not a timestamp.');
  return parsed.toISOString();
}

/**
 * `timestamp with time zone` column that reads and writes ISO 8601 strings in UTC (D-58), never
 * `Date` objects, so rows are JSON-safe across server actions, the API and SSE.
 */
export const isoTimestamp = customType<{ data: string; driverData: string | Date }>({
  dataType: () => 'timestamp with time zone',
  toDriver: (value) => value,
  fromDriver: (value) => toIsoUtc(value),
});

/** `created_at` and `updated_at` (SPEC §10). Migrations add a trigger that maintains `updated_at`. */
export const timestamps = () => ({
  createdAt: isoTimestamp('created_at').notNull().default(sql`now()`),
  updatedAt: isoTimestamp('updated_at').notNull().default(sql`now()`),
});
