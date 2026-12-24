// Database access for the identity layer (D-81), exported as `@weir/db/auth` and importable only
// by packages/auth (.dependency-cruiser.cjs `auth-store-only-in-auth`).
//
// Better Auth's Drizzle adapter needs a database handle, which packages/db otherwise never hands
// out. It gets the weir_app pool (SEC-01: no BYPASSRLS) with no tenant settings, so it can reach
// only the tables without RLS: users, sessions, accounts, verifications and auth_throttles. Every
// tenant table (organisations, members, invitations, workspaces, ...) stays invisible to it; those
// are written by @weir/core inside withTenant().

import { sql } from 'drizzle-orm';
import { appDatabase, type Database, sharedAppDatabase } from './client';
import * as schema from './schema';

/** The Drizzle schema Better Auth maps its models onto (model name → table). */
export const authSchema = {
  user: schema.users,
  session: schema.sessions,
  account: schema.accounts,
  verification: schema.verifications,
  twoFactor: schema.twoFactors,
  passkey: schema.passkeys,
  organization: schema.organisations,
  member: schema.members,
  invitation: schema.invitations,
} as const;

export type AuthDatabase = Database;

/**
 * The weir_app database for Better Auth. Synchronous because Better Auth is configured
 * synchronously; the RLS role check (appDatabase) runs in the background and fails the first
 * query's caller loudly if DATABASE_URL points at a superuser or BYPASSRLS role.
 */
export function authDatabase(): AuthDatabase {
  const db = sharedAppDatabase();
  appDatabase().catch(() => {
    // Reported again by the next query through withTenant() or the throttle helpers below.
  });
  return db;
}

export interface ThrottleState {
  /** Attempts recorded in the current window, including this one for `hitThrottle`. */
  count: number;
  /** When the current window started (ISO 8601 UTC). */
  windowStartedAt: string;
}

/**
 * Records one attempt against `key` in a fixed window of `windowSeconds` and returns the count in
 * the current window. An expired window restarts at 1. Atomic under concurrency (one upsert).
 */
export async function hitThrottle(key: string, windowSeconds: number): Promise<ThrottleState> {
  const db = await appDatabase();
  const result = await db.$client.query<{ count: number; window_started_at: Date }>(
    `insert into auth_throttles as t (key, count, window_started_at)
       values ($1, 1, now())
     on conflict (key) do update set
       count = case when t.window_started_at <= now() - make_interval(secs => $2)
                    then 1 else t.count + 1 end,
       window_started_at = case when t.window_started_at <= now() - make_interval(secs => $2)
                                then now() else t.window_started_at end
     returning count, window_started_at`,
    [key, windowSeconds],
  );
  const row = result.rows[0];
  if (!row) throw new Error('Throttle upsert returned no row.');
  return { count: row.count, windowStartedAt: row.window_started_at.toISOString() };
}

/** The count in the current window for `key` without recording an attempt (0 when expired). */
export async function peekThrottle(key: string, windowSeconds: number): Promise<number> {
  const db = await appDatabase();
  const result = await db.$client.query<{ count: number }>(
    `select count from auth_throttles
      where key = $1 and window_started_at > now() - make_interval(secs => $2)`,
    [key, windowSeconds],
  );
  return result.rows[0]?.count ?? 0;
}

/**
 * Gives back one attempt recorded by `hitThrottle` in the current window, never going below zero.
 * Used for reservations that turn out not to count (for example a sign-in that succeeded). A
 * window that has already ended is left alone. Atomic under concurrency (one update).
 */
export async function releaseThrottle(key: string, windowSeconds: number): Promise<void> {
  const db = await appDatabase();
  await db.$client.query(
    `update auth_throttles set count = greatest(count - 1, 0)
      where key = $1 and window_started_at > now() - make_interval(secs => $2)`,
    [key, windowSeconds],
  );
}

/** Clears the counter for `key` (for example after a successful sign-in). */
export async function resetThrottle(key: string): Promise<void> {
  const db = await appDatabase();
  await db.execute(sql`delete from auth_throttles where key = ${key}`);
}

/** Deletes counters whose window ended more than `olderThanSeconds` ago. Returns rows removed. */
export async function pruneThrottles(olderThanSeconds: number): Promise<number> {
  const db = await appDatabase();
  const result = await db.$client.query(
    'delete from auth_throttles where window_started_at < now() - make_interval(secs => $1)',
    [olderThanSeconds],
  );
  return result.rowCount ?? 0;
}
