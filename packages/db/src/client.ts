// The only module in the repo that creates Postgres connections (CLAUDE.md golden rule 1, SEC-02).
// .dependency-cruiser.cjs (`no-raw-db-client`) rejects any import of `pg`, the Drizzle drivers or
// this file from outside packages/db, and src/index.ts does not re-export anything from here
// that hands out a connection. Application code reaches the database only through withTenant().
//
// Two separate pools (SEC-01):
//   app    role weir_app, subject to RLS. DATABASE_URL. Used by withTenant().
//   owner  role weir_owner, owns every object. DATABASE_OWNER_URL. Migrations and owner-only
//          scripts inside packages/db; never exported to application code.

import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema';

export type Database = NodePgDatabase<typeof schema> & { $client: pg.Pool };
/** The transaction handle withTenant() passes to its callback. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

export type DatabaseRole = 'app' | 'owner';

const ENV_VAR: Record<DatabaseRole, string> = {
  app: 'DATABASE_URL',
  owner: 'DATABASE_OWNER_URL',
};

export interface DatabaseConfig {
  /** Connection string for weir_app. Defaults to `DATABASE_URL`. */
  appUrl?: string;
  /** Connection string for weir_owner. Defaults to `DATABASE_OWNER_URL`. */
  ownerUrl?: string;
  /** Maximum connections per pool. Defaults to `DATABASE_POOL_MAX`, else 10. */
  poolMax?: number;
}

interface OpenDatabase {
  db: Database;
  close: () => Promise<void>;
}

let config: DatabaseConfig = {};
const open: Partial<Record<DatabaseRole, OpenDatabase>> = {};
let appRoleChecked: Promise<void> | undefined;

/** Thrown when a connection string is missing or the runtime role could bypass RLS. */
export class DatabaseConfigError extends Error {
  readonly code = 'database_config';

  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigError';
  }
}

function urlFor(role: DatabaseRole): string {
  const url = (role === 'app' ? config.appUrl : config.ownerUrl) ?? process.env[ENV_VAR[role]];
  if (!url) {
    throw new DatabaseConfigError(
      `No connection string for the ${role} role. Set ${ENV_VAR[role]} (see .env.example).`,
    );
  }
  return url;
}

function poolMax(): number {
  const fromEnv = Number(process.env.DATABASE_POOL_MAX);
  return config.poolMax ?? (Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : 10);
}

/** Creates a pool and its Drizzle wrapper. Every pg.Pool in the repo is constructed here. */
export function openDatabase(role: DatabaseRole, url: string, max = poolMax()): OpenDatabase {
  const pool = new pg.Pool({
    connectionString: url,
    max,
    application_name: `weir-${role}`,
    // Store and compare timestamps in UTC whatever the server default (NFR-09).
    options: '-c TimeZone=UTC',
  });
  // An idle client that loses its connection emits 'error' on the pool; without a listener that
  // would crash the process. The pool discards the client, so surface it as a warning only.
  pool.on('error', (error) => {
    process.emitWarning(`Idle ${role} database connection failed: ${error.message}`);
  });
  return { db: drizzle(pool, { schema }), close: () => pool.end() };
}

function shared(role: DatabaseRole): Database {
  const existing = open[role];
  if (existing) {
    return existing.db;
  }
  const created = openDatabase(role, urlFor(role));
  open[role] = created;
  return created.db;
}

/**
 * Sets connection strings and pool size explicitly (tests, scripts), instead of the environment.
 * Closes pools opened under the previous configuration.
 */
export async function configureDatabase(next: DatabaseConfig): Promise<void> {
  await closeDatabase();
  config = { ...next };
}

const closeHooks = new Set<() => Promise<void>>();

/**
 * Runs `hook` at the start of every closeDatabase(), before the pools close: for modules of this
 * package that keep state on a pool (the job producer, job-queue.ts).
 */
export function onDatabaseClose(hook: () => Promise<void>): void {
  closeHooks.add(hook);
}

/** Closes both pools. The next query reopens them. Call on graceful shutdown. */
export async function closeDatabase(): Promise<void> {
  await Promise.all([...closeHooks].map((hook) => hook()));
  const pools = [open.app, open.owner];
  delete open.app;
  delete open.owner;
  appRoleChecked = undefined;
  await Promise.all(pools.map((p) => p?.close()));
}

/**
 * Refuses to run tenant queries on a role that ignores RLS (superuser or BYPASSRLS), so a
 * misconfigured DATABASE_URL fails loudly instead of silently leaking across tenants (SEC-01).
 */
async function assertAppRole(db: Database): Promise<void> {
  const result = await db.$client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    'select rolsuper, rolbypassrls from pg_roles where rolname = current_user',
  );
  const role = result.rows[0];
  if (!role || role.rolsuper || role.rolbypassrls) {
    throw new DatabaseConfigError(
      'DATABASE_URL must use a role that is subject to row level security (weir_app), not a superuser or BYPASSRLS role.',
    );
  }
}

/** The weir_app pool, checked once to be subject to RLS. Only withTenant() uses it. */
export async function appDatabase(): Promise<Database> {
  const db = shared('app');
  if (!appRoleChecked) {
    const check = assertAppRole(db);
    appRoleChecked = check;
    check.catch(() => {
      // Re-check on the next call, for example after DATABASE_URL is fixed.
      if (appRoleChecked === check) {
        appRoleChecked = undefined;
      }
    });
  }
  await appRoleChecked;
  return db;
}

/**
 * The weir_app pool without waiting for the role check, for configuration that must be built
 * synchronously (Better Auth, via auth-store.ts). Not exported from the package root.
 */
export function sharedAppDatabase(): Database {
  return shared('app');
}

/** The weir_owner pool. Bypasses nothing (tables FORCE RLS) but owns every object. */
export function ownerDatabase(): Database {
  return shared('owner');
}

/** The app connection string, for the dedicated LISTEN connection (listener.ts). */
export function appUrl(): string {
  return urlFor('app');
}

/** The owner connection string, for one-off owner connections such as the migration runner. */
export function ownerUrl(): string {
  return urlFor('owner');
}
