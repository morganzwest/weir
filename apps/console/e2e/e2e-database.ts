// The E2E suite's own database (D-141). The console E2E used to share the dev database
// (`weir`) with whatever else was attached to it: a `docker-compose.apps.yml` engine built
// from older code took the suite's `run.advance` jobs and left approved runs waiting, and the
// gate traffic and seed tenant added jobs the suite's engine had to work. Every E2E process
// (`next dev`, api, engine, the fixtures and the psql helpers) now points at `weir_e2e` in the
// same dev Postgres container, created, given the roles script and migrated before the servers
// start. The dev database and its volume are never touched.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** A value from the environment, else from the repository root .env, else the fallback. */
export function envOrDotEnv(key: string, fallback: string): string {
  const fromEnv = process.env[key];
  if (fromEnv) return fromEnv;
  const file = `${repoRoot}.env`;
  if (existsSync(file)) {
    const value = parseEnv(readFileSync(file, 'utf8'))[key];
    if (value) return value;
  }
  return fallback;
}

/** The same server and credentials, another database. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function psql(container: string, database: string, args: string[]): string {
  const command = ['exec', container, 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'];
  return execFileSync('docker', [...command, '-d', database, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Creates the database when it is missing, applies the idempotent roles script the container ran
 * for the dev database (grants, extensions, the pgboss schema) and runs the migrations as
 * weir_owner. Safe to repeat: an existing database only gets the pending migrations.
 */
export function prepareE2eDatabase(options: {
  container: string;
  database: string;
  ownerUrl: string;
}): void {
  const { container, database, ownerUrl } = options;
  if (!NAME.test(database)) throw new Error(`Invalid E2E database name: ${database}`);
  const exists = psql(container, 'postgres', [
    '-At',
    '-c',
    `select 1 from pg_database where datname = '${database}'`,
  ]);
  if (exists !== '1') psql(container, 'postgres', ['-c', `create database ${database}`]);
  psql(container, database, ['-q', '-f', '/docker-entrypoint-initdb.d/00-roles.sql']);
  execFileSync('pnpm', ['--filter', '@weir/db', 'run', 'db:migrate'], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: process.platform === 'win32',
    env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
  });
}
