import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';
import { envOrDotEnv, prepareE2eDatabase, withDatabase } from './e2e/e2e-database';
import { SETUP_TOKEN } from './e2e/set-up';

/**
 * Playwright for the console (CONVENTIONS §11: E2E and axe in both themes).
 *
 * By default this starts `next dev` on WEB_E2E_PORT (3100, away from the usual 3000), because
 * some pages under test, such as the `/_ui` kit page, exist only in development. Set
 * WEB_E2E_BASE_URL to test an already running console instead (for example the docker compose
 * stack); no server is started then.
 */
const port = Number(process.env.WEB_E2E_PORT ?? 3100);
const externalBaseUrl = process.env.WEB_E2E_BASE_URL;
const baseURL = externalBaseUrl ?? `http://127.0.0.1:${port}`;
const ci = Boolean(process.env.CI);
// One `next dev` server, api and engine serve every worker. Playwright's default (half the CPUs)
// starves them on large machines (12 workers on 24 threads made the 2 s live-delivery checks and
// sign-in redirects time out). The server's single event loop renders every page, server action
// and live refetch, so more workers queue behind it rather than run faster: 6 still made server
// actions wait 15 s and lists miss their 5 s refresh. At most 4 unless WEB_E2E_WORKERS says
// otherwise (D-141).
const workers = process.env.WEB_E2E_WORKERS
  ? Number(process.env.WEB_E2E_WORKERS)
  : Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)));
// The api the live stream (T1.7) and the E2E's curl calls go to. Started next to `next dev` on
// WEB_E2E_API_PORT (3101) with the same Better Auth secret, so it accepts the console's cookie.
const apiPort = Number(process.env.WEB_E2E_API_PORT ?? 3101);
const apiUrl = process.env.WEB_E2E_API_URL ?? `http://127.0.0.1:${apiPort}`;
process.env.WEB_E2E_API_URL = apiUrl;
// The engine's health port; its capability callback listens on the next port.
const enginePort = Number(process.env.WEB_E2E_ENGINE_PORT ?? 3102);
// T7.10: the stub PMS MCP server connections.spec.ts connects to.
const pmsMcpPort = Number(process.env.WEB_E2E_PMS_MCP_PORT ?? 4319);
process.env.WEB_E2E_PMS_MCP_URL = `http://127.0.0.1:${pmsMcpPort}/mcp`;
// The suite's own database in the dev Postgres container (D-141), so nothing else attached to the
// dev database (an apps stack engine, gate traffic, the seed tenant) works or adds to its jobs and
// rows. Prepared once in the runner; the workers inherit the variables set here.
const e2eDatabase = process.env.WEB_E2E_DATABASE ?? 'weir_e2e';
const pgContainer = process.env.WEB_E2E_PG_CONTAINER ?? 'weir-dev-postgres-1';
const databaseUrl = externalBaseUrl
  ? (process.env.DATABASE_URL ?? 'postgres://weir_app:weir_app@localhost:5432/weir')
  : withDatabase(
      envOrDotEnv('DATABASE_URL', 'postgres://weir_app:weir_app@localhost:5432/weir'),
      e2eDatabase,
    );
// knip loads this file only to read it (lint:unused, CI has no dev Postgres container): no side effects.
const loadedByKnip = process.argv.some((arg) => /[\\/]knip([\\/]|(\.js)?$)/.test(arg));
if (!externalBaseUrl && !loadedByKnip && process.env.WEB_E2E_DATABASE_READY !== databaseUrl) {
  prepareE2eDatabase({
    container: pgContainer,
    database: e2eDatabase,
    ownerUrl: withDatabase(
      envOrDotEnv('DATABASE_OWNER_URL', 'postgres://weir_owner:weir_owner@localhost:5432/weir'),
      e2eDatabase,
    ),
  });
  process.env.WEB_E2E_DATABASE_READY = databaseUrl;
  // The specs' fixtures and psql helpers read these.
  process.env.DATABASE_URL = databaseUrl;
  process.env.POSTGRES_DB = e2eDatabase;
}
const authSecret = process.env.BETTER_AUTH_SECRET ?? 'e2e-only-secret-0123456789abcdef0123456789';
// Settings > Model providers (T3.3): the console seals provider keys with a local KEK and tests
// keys with the fake adapters (D-117). The dev key is used when it exists (D-111, D-126), so a
// database seeded with it can still be opened; otherwise a throwaway one created once per machine.
const devKek = fileURLToPath(new URL('../../infra/compose/secrets/dev-kek', import.meta.url));
const kekFile =
  process.env.WEIR_KEK_LOCAL_FILE ?? (existsSync(devKek) ? devKek : join(tmpdir(), 'weir-e2e-kek'));
try {
  writeFileSync(
    kekFile,
    `${randomBytes(32).toString('base64')}
`,
    { flag: 'wx', mode: 0o600 },
  );
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
}
// Fixture scripts the specs run (e2e-playground.ts connects the fake providers) seal with the
// same KEK as the console and engine.
process.env.WEIR_KEK_LOCAL_FILE = kekFile;
// Every spec sets up its own organisation, and some add the seeded tenant with `pnpm db:seed`; a
// real install allows one (ADR 0004).
process.env.WEIR_ORGANISATIONS = 'many';

export default defineConfig({
  testDir: './e2e',
  // Compiles every route before the first test (D-141).
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: true,
  workers,
  forbidOnly: ci,
  retries: ci ? 2 : 0,
  // Every assertion waits on `next dev`, which renders in development mode on one event loop
  // shared by all workers: a live refresh or a server action answer that takes 1 s alone takes
  // several under a full run. 10 s instead of Playwright's 5 s (D-141); checks of a stated
  // latency, such as live delivery within 2 s, keep their own timeout.
  expect: { timeout: 10_000 },
  reporter: ci
    ? [['github'], ['html', { open: 'never' }]]
    : [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL,
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  ...(externalBaseUrl
    ? {}
    : {
        webServer: [
          {
            command: `pnpm exec next dev --port ${port} --hostname 127.0.0.1`,
            url: `${baseURL}/health`,
            reuseExistingServer: !ci,
            timeout: 180_000,
            // Sign-in E2E (T1.1) needs the dev stack: Postgres migrated (`pnpm db:migrate`) and
            // Mailpit (docker-compose.dev.yml). Values from the environment or .env win.
            env: {
              NEXT_TELEMETRY_DISABLED: '1',
              // Next.js's badge covers the account menu button.
              WEIR_NEXT_DEV_BADGE: 'off',
              DATABASE_URL: databaseUrl,
              BETTER_AUTH_URL: baseURL,
              BETTER_AUTH_SECRET: authSecret,
              SMTP_URL: process.env.SMTP_URL ?? 'smtp://127.0.0.1:1025',
              EMAIL_FROM: 'Weir <no-reply@weir.localhost>',
              // Deterministic and offline: the breach check has unit tests of its own.
              HIBP_ENABLED: 'false',
              // `/v1/stream` is proxied to this api (D-90).
              WEIR_API_URL: apiUrl,
              WEIR_KEK_LOCAL_FILE: kekFile,
              WEIR_MODEL_PROVIDERS: 'fake',
              // T7.2, D-160: the specs' new organisations do not require two-factor
              // (two-factor.spec.ts turns it on); passkeys need a host name, not 127.0.0.1, as
              // the WebAuthn relying party, so two-factor.spec.ts uses localhost.
              WEIR_NEW_ORG_REQUIRE_MFA: 'false',
              WEIR_ORGANISATIONS: 'many',
              WEIR_SETUP_TOKEN: SETUP_TOKEN,
              PASSKEY_RP_ID: 'localhost',
              PASSKEY_ORIGINS: `http://localhost:${port}`,
              // T7.10: the stub PMS MCP server listens on 127.0.0.1 (development flag only).
              WEIR_MCP_ALLOW_PRIVATE: 'true',
            },
          },
          {
            command: 'pnpm --dir ../api exec node --import tsx src/main.ts',
            url: `${apiUrl}/health`,
            reuseExistingServer: !ci,
            timeout: 120_000,
            env: {
              API_HOST: '127.0.0.1',
              API_PORT: String(apiPort),
              DATABASE_URL: databaseUrl,
              BETTER_AUTH_URL: baseURL,
              BETTER_AUTH_SECRET: authSecret,
              // Web chat channel secrets (T3.10, D-124) are sealed with the console's KEK.
              WEIR_KEK_LOCAL_FILE: kekFile,
              OTEL_SDK_DISABLED: 'true',
              LOG_LEVEL: 'warn',
            },
          },
          {
            // The engine works the runs the Run page's actions queue (T2.8 retry journey). Code
            // steps are never reached in the E2E, so the sandbox values only satisfy the config.
            command: 'pnpm --dir ../engine exec node --import tsx src/main.ts',
            url: `http://127.0.0.1:${enginePort}/health`,
            reuseExistingServer: !ci,
            timeout: 120_000,
            env: {
              DATABASE_URL: databaseUrl,
              ENGINE_HEALTH_HOST: '127.0.0.1',
              ENGINE_HEALTH_PORT: String(enginePort),
              ENGINE_CALLBACK_PORT: String(enginePort + 1),
              SANDBOX_SECRET: 'e2e-only-sandbox-secret-0123456789abcdef',
              // knowledge.ingest (T3.6, D-121): the fake embedder, and the console's KEK for keys.
              WEIR_MODEL_PROVIDERS: 'fake',
              WEIR_KEK_LOCAL_FILE: kekFile,
              // T7.10: mcp steps and agent tool calls reach the stub PMS MCP server.
              WEIR_MCP_ALLOW_PRIVATE: 'true',
              OTEL_SDK_DISABLED: 'true',
              LOG_LEVEL: 'warn',
            },
          },
          {
            // T7.10: the stub PMS MCP server (packages/testing), with the demo token.
            command: 'node ../../packages/testing/src/pms-mcp-stub.ts',
            url: `http://127.0.0.1:${pmsMcpPort}/health`,
            reuseExistingServer: !ci,
            timeout: 30_000,
            env: { PMS_MCP_PORT: String(pmsMcpPort), PMS_MCP_TOKEN: 'demo-pms-mcp-token' },
          },
        ],
      }),
});
