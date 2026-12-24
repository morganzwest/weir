#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: standalone runner, not a Turborepo task
// The Phase 4 release gate (SPEC §12 item 1 journeys 1 to 4, BUILD_PLAN Phase 4, D-138):
// a fresh containerised stack, migrated and seeded, and the Playwright gate suite against it.
//
//   pnpm test:gate                    down, build, up, migrate, seed, run the suite, leave it up
//   pnpm test:gate -- --repeat 3      run the suite three times in a row (all must pass)
//   pnpm test:gate -- --no-build      reuse the :gate images
//   pnpm test:gate -- --reuse         skip down/up/migrate/seed: run against the stack that is up
//   pnpm test:gate -- --down          stop and remove the gate stack (its database is on tmpfs)
//   pnpm test:gate -- -- <args>       anything after a second `--` goes to Playwright
//   pnpm test:gate -- --production <domain>
//                                     no local stack: the production gate (T8.7, D-182,
//                                     apps/console/e2e-gate/production.prod.ts) against
//                                     https://{app,api,hooks,mcp}.<domain>; needs GATE_OWNER_EMAIL,
//                                     GATE_OWNER_PASSWORD and GATE_OWNER_TOTP_SECRET in the shell
//                                     (docs/runbooks/cut-over.md). GATE_WEB_URL and GATE_API_URL
//                                     override the URLs for a rehearsal against a local stack.
//
// The stack is its own compose project, `weir-gate`, on its own host ports (web 3300, api 3301,
// engine 3302, Postgres 5442, Mailpit 8035), so it never touches the dev stack or its database:
// docker-compose.apps.yml + the fake models overlay (infra/demo/phase-3) + the gate overlay
// (infra/demo/phase-4: Postgres on tmpfs, :gate image tags, the partner stub).

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pnpmCommand } from './pnpm-command.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const say = (message) => process.stdout.write(`[gate] ${message}\n`);
const fail = (message) => {
  process.stderr.write(`[gate] ${message}\n`);
  process.exit(1);
};

const envFile = resolve(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const PROJECT = 'weir-gate';
const GATE = {
  POSTGRES_PORT: '5442',
  WEB_HOST_PORT: '3300',
  API_HOST_PORT: '3301',
  ENGINE_HOST_PORT: '3302',
  OTEL_GRPC_PORT: '4337',
  OTEL_HTTP_PORT: '4338',
  OTEL_HEALTH_PORT: '13143',
  JAEGER_UI_PORT: '16696',
  MAILPIT_SMTP_PORT: '1035',
  MAILPIT_UI_PORT: '8035',
  // Offline and deterministic: sign-up in journey 1 must not call Have I Been Pwned.
  HIBP_ENABLED: 'false',
  // The gate overlay allow-lists the partner stub; nothing else may be private.
  WEIR_EGRESS_PRIVATE_HOSTS: 'api.sms-gateway.example,api.payments.example',
};
// The gate's own ports win over .env and the shell: it must never point at the dev stack.
Object.assign(process.env, GATE);

const db = process.env.POSTGRES_DB || 'weir';
const ownerPassword = process.env.WEIR_OWNER_PASSWORD || 'weir_owner';
const appPassword = process.env.WEIR_APP_PASSWORD || 'weir_app';
const webUrl = `http://127.0.0.1:${GATE.WEB_HOST_PORT}`;
const stackEnv = {
  ...process.env,
  DATABASE_URL: `postgres://weir_app:${appPassword}@127.0.0.1:${GATE.POSTGRES_PORT}/${db}`,
  DATABASE_OWNER_URL: `postgres://weir_owner:${ownerPassword}@127.0.0.1:${GATE.POSTGRES_PORT}/${db}`,
  BETTER_AUTH_URL: webUrl,
  WEIR_MODEL_PROVIDERS: 'fake',
};

const argv = process.argv.slice(2);
// pnpm (12, pinned in package.json) passes the `--` of `pnpm test:gate -- …` through: drop it.
if (argv[0] === '--') argv.shift();
const split = argv.indexOf('--');
const own = split < 0 ? argv : argv.slice(0, split);
const playwrightArgs = split < 0 ? [] : argv.slice(split + 1);
const flag = (name) => own.includes(name);
const productionAt = own.indexOf('--production');
const repeatAt = own.indexOf('--repeat');
const repeat = repeatAt >= 0 ? Number(own[repeatAt + 1]) : 1;
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) fail('--repeat takes 1 to 20.');
// An unknown option fails here rather than rebuilding the stack and passing it on to Playwright.
const unknown = own.filter(
  (arg, i) =>
    !['--repeat', '--no-build', '--reuse', '--down', '--production'].includes(arg) &&
    (repeatAt < 0 || i !== repeatAt + 1) &&
    (productionAt < 0 || i !== productionAt + 1),
);
if (unknown.length > 0) {
  fail(`Unknown option ${unknown[0]}. Playwright options go after a second --.`);
}

const composeFiles = [
  ['infra', 'compose', 'docker-compose.apps.yml'],
  ['infra', 'demo', 'phase-3', 'docker-compose.demo.yml'],
  ['infra', 'demo', 'phase-4', 'docker-compose.gate.yml'],
].flatMap((parts) => ['-f', resolve(root, ...parts)]);

// pnpm's own entry, started without a shell: cmd.exe would mangle quoted arguments such as
// `-g "journey 2"` on Windows (Phase 4 review).
const pnpm = pnpmCommand();

function run(command, args, options = {}) {
  let file = command;
  let argv = args;
  if (command === 'pnpm') {
    if (!pnpm) fail('pnpm not found: run the gate with "pnpm test:gate".');
    file = pnpm.command;
    argv = [...pnpm.prefix, ...args];
  }
  const result = spawnSync(file, argv, {
    cwd: root,
    stdio: 'inherit',
    env: options.env ?? process.env,
    shell: false,
  });
  if (result.error) fail(`${command} failed to start: ${result.error.message}`);
  return result.status ?? 1;
}

const compose = (...args) => run('docker', ['compose', '-p', PROJECT, ...composeFiles, ...args]);

if (productionAt >= 0) {
  // The production gate (D-182): no compose, no migrations, no seed, no database access; only
  // the public hosts, as a person or a partner sees them.
  if (['--no-build', '--reuse', '--down'].some(flag)) {
    fail('--production runs against a live stack: --no-build, --reuse and --down do not apply.');
  }
  const domain = own[productionAt + 1] ?? '';
  if (!/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    fail('--production takes the stack domain, e.g. --production weirlabs.ai.');
  }
  const host = (name) => `https://${name}.${domain}`;
  const productionEnv = {
    ...process.env,
    GATE_WEB_URL: process.env.GATE_WEB_URL || host('app'),
    GATE_API_URL: process.env.GATE_API_URL || host('api'),
    GATE_HOOKS_URL: process.env.GATE_HOOKS_URL || process.env.GATE_API_URL || host('hooks'),
    GATE_MCP_URL: process.env.GATE_MCP_URL || process.env.GATE_API_URL || host('mcp'),
    GATE_OWNER_EMAIL: process.env.GATE_OWNER_EMAIL ?? '',
    GATE_OWNER_PASSWORD: process.env.GATE_OWNER_PASSWORD ?? '',
    GATE_OWNER_TOTP_SECRET: process.env.GATE_OWNER_TOTP_SECRET ?? '',
  };
  for (const name of ['GATE_OWNER_EMAIL', 'GATE_OWNER_PASSWORD']) {
    if (!productionEnv[name]) fail(`Set ${name} in the shell (never in a file).`);
  }
  say(`Production gate against ${productionEnv.GATE_WEB_URL}`);
  const status = run(
    'pnpm',
    [
      '--filter',
      '@weir/console',
      'exec',
      'playwright',
      'test',
      '-c',
      'playwright.production.config.ts',
      ...playwrightArgs,
    ],
    { env: productionEnv },
  );
  say(status === 0 ? 'Production gate passed' : 'Production gate FAILED');
  process.exit(status === 0 ? 0 : 1);
}

if (flag('--down')) {
  process.exit(compose('down', '--remove-orphans'));
}

if (!flag('--reuse')) {
  // D-111: the engine and the seed share the dev key that seals connection credentials.
  const devKek = resolve(root, 'infra', 'compose', 'secrets', 'dev-kek');
  if (!existsSync(devKek)) {
    mkdirSync(dirname(devKek), { recursive: true });
    writeFileSync(devKek, `${randomBytes(32).toString('base64')}\n`, { flag: 'wx', mode: 0o644 });
    say(`Created the dev key ${devKek}`);
  }
  if (!existsSync(resolve(root, 'infra', 'demo', 'phase-4', '.certs', 'server.crt'))) {
    if (run('sh', [resolve(root, 'infra', 'demo', 'phase-4', 'make-certs.sh')]) !== 0) {
      fail('Could not make the partner stub certificates (needs sh and openssl).');
    }
  }
  say('Removing any earlier gate stack (its database is on tmpfs, so the next one is fresh)');
  if (compose('down', '--remove-orphans') !== 0) fail('docker compose down failed.');
  const up = ['up', '--detach', '--wait', '--wait-timeout', '300'];
  if (!flag('--no-build')) up.splice(1, 0, '--build');
  say(`Starting ${PROJECT}: ${webUrl}`);
  if (compose(...up) !== 0) fail('docker compose up failed.');
  say('Migrating');
  if (run('pnpm', ['db:migrate'], { env: stackEnv }) !== 0) fail('pnpm db:migrate failed.');
  say('Seeding the reference tenant with the fake model providers');
  if (run('pnpm', ['db:seed'], { env: stackEnv }) !== 0) fail('pnpm db:seed failed.');
}

const testEnv = {
  ...stackEnv,
  GATE_WEB_URL: webUrl,
  GATE_API_URL: `http://127.0.0.1:${GATE.API_HOST_PORT}`,
  GATE_MAILPIT_URL: `http://127.0.0.1:${GATE.MAILPIT_UI_PORT}`,
  GATE_PG_CONTAINER: `${PROJECT}-postgres-1`,
  GATE_PARTNERS_CONTAINER: `${PROJECT}-partners-1`,
  POSTGRES_DB: db,
};
let failed = 0;
for (let i = 1; i <= repeat; i++) {
  say(`Gate suite, run ${i} of ${repeat}`);
  const status = run(
    'pnpm',
    [
      '--filter',
      '@weir/console',
      'exec',
      'playwright',
      'test',
      '-c',
      'playwright.gate.config.ts',
      ...playwrightArgs,
    ],
    { env: testEnv },
  );
  if (status !== 0) failed++;
  say(`Run ${i} of ${repeat}: ${status === 0 ? 'passed' : 'FAILED'}`);
}
say(failed === 0 ? `Gate passed ${repeat} of ${repeat}` : `Gate failed ${failed} of ${repeat}`);
say(`The stack is still up (${webUrl}); stop it with: pnpm test:gate -- --down`);
process.exit(failed === 0 ? 0 : 1);
