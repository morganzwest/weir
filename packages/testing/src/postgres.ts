// Testcontainers helper for integration tests: a throwaway Postgres built from the same
// infra/postgres/Dockerfile as local dev and production, with the weir_owner and weir_app
// roles from infra/postgres/init/00-roles.sql and the repo's migrations applied (SEC-01).
//
// This package must not open Postgres connections itself (.dependency-cruiser.cjs
// `no-raw-db-client`), so migrations are applied by a callback, normally `runMigrations` from
// @weir/db:
//
//   const pg = await startPostgres({ migrate: runMigrations });
//   await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
//   ...
//   await pg.stop();

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

const POSTGRES_PORT = 5432;
const DATABASE = 'weir';
/** Image tag for the locally built test image; kept between runs so the layer cache applies. */
const DEFAULT_TEST_IMAGE = 'weir-postgres:16-test';
const infraPostgresDir = fileURLToPath(new URL('../../../infra/postgres', import.meta.url));

export interface StartPostgresOptions {
  /**
   * Applies migrations as weir_owner, given the owner connection string. Normally
   * `runMigrations` from @weir/db. Omit to get a database with roles but no tables.
   */
  migrate?: (ownerUrl: string) => Promise<void>;
}

export interface TestPostgres {
  /** weir_app: the runtime role, subject to RLS. Use for everything under test. */
  appUrl: string;
  /** weir_owner: owns the schema; what migrations run as. */
  ownerUrl: string;
  /** postgres superuser: only for tests that prove misconfiguration is rejected. */
  superuserUrl: string;
  /**
   * Runs SQL with psql inside the container (unaligned, tuples only) and returns its output.
   * For tests that must act outside withTenant, such as tampering with append-only tables to
   * prove verification catches it. `role` defaults to the postgres superuser.
   */
  psql: (query: string, role?: PsqlRole) => Promise<string>;
  /** Stops and removes the container. */
  stop: () => Promise<void>;
}

let imageBuild: Promise<string> | undefined;

/**
 * The image to run: `WEIR_TEST_POSTGRES_IMAGE` when set (for example a CI-built image),
 * otherwise infra/postgres/Dockerfile built once per process. The docker CLI is used rather than
 * Testcontainers' API build because the Dockerfile needs BuildKit (`RUN --mount`, `ADD
 * --checksum`, TARGETARCH), which the Engine API build path does not reliably provide.
 */
function postgresImage(): Promise<string> {
  const preset = process.env.WEIR_TEST_POSTGRES_IMAGE;
  if (preset) {
    return Promise.resolve(preset);
  }
  if (!imageBuild) {
    const build = promisify(execFile)(
      'docker',
      ['build', '--quiet', '--tag', DEFAULT_TEST_IMAGE, infraPostgresDir],
      { env: { ...process.env, DOCKER_BUILDKIT: '1' }, maxBuffer: 16 * 1024 * 1024 },
    ).then(
      () => DEFAULT_TEST_IMAGE,
      (error: unknown) => {
        imageBuild = undefined;
        const stderr = (error as { stderr?: unknown }).stderr;
        throw new Error(
          `Could not build infra/postgres/Dockerfile. Is Docker running?
${typeof stderr === 'string' ? stderr : ''}`,
          { cause: error },
        );
      },
    );
    imageBuild = build;
  }
  return imageBuild;
}

const secret = () => randomBytes(18).toString('base64url');

function connectionString(container: StartedTestContainer, user: string, password: string) {
  const host = container.getHost();
  const port = container.getMappedPort(POSTGRES_PORT);
  return `postgres://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${DATABASE}`;
}

/** Roles {@link TestPostgres.psql} can connect as (local socket, trust auth in the image). */
export type PsqlRole = 'postgres' | 'weir_owner' | 'weir_app';

async function psql(
  container: StartedTestContainer,
  query: string,
  role: PsqlRole = 'postgres',
): Promise<string> {
  const result = await container.exec([
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    role,
    '-d',
    DATABASE,
    '-tAc',
    query,
  ]);
  if (result.exitCode !== 0) {
    throw new Error(`psql failed in the test container: ${result.stderr || result.output}`);
  }
  return result.stdout.trim();
}

/** Starts a fresh Postgres with Weir roles (and migrations when `migrate` is given). */
export async function startPostgres(options: StartPostgresOptions = {}): Promise<TestPostgres> {
  const passwords = { superuser: secret(), owner: secret(), app: secret() };
  const container = await new GenericContainer(await postgresImage())
    .withEnvironment({
      POSTGRES_USER: 'postgres',
      POSTGRES_PASSWORD: passwords.superuser,
      POSTGRES_DB: DATABASE,
      // Read by infra/postgres/init/00-roles.sql, which the image's entrypoint runs on init.
      WEIR_OWNER_PASSWORD: passwords.owner,
      WEIR_APP_PASSWORD: passwords.app,
    })
    .withCommand(['postgres', '-c', 'fsync=off', '-c', 'full_page_writes=off'])
    .withTmpFs({ '/var/lib/postgresql/data': 'rw' })
    .withExposedPorts(POSTGRES_PORT)
    // The entrypoint logs this once for the temporary init server and once for the real one.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(120_000)
    .start();

  try {
    // 00-roles.sql runs during init; fail fast if the image did not apply it.
    const roles = await psql(
      container,
      "select count(*) from pg_roles where rolname in ('weir_owner', 'weir_app') and rolcanlogin and not rolsuper and not rolbypassrls",
    );
    if (roles !== '2') {
      throw new Error('infra/postgres/init/00-roles.sql did not create the Weir roles.');
    }

    const ownerUrl = connectionString(container, 'weir_owner', passwords.owner);
    await options.migrate?.(ownerUrl);

    return {
      appUrl: connectionString(container, 'weir_app', passwords.app),
      ownerUrl,
      superuserUrl: connectionString(container, 'postgres', passwords.superuser),
      psql: (query, role) => psql(container, query, role),
      stop: async () => {
        await container.stop();
      },
    };
  } catch (error) {
    await container.stop();
    throw error;
  }
}
