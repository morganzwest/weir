#!/usr/bin/env node
// Cross-platform wrapper around `docker compose` for the local dev stack (BUILD_PLAN T0.2).
//
//   node infra/scripts/compose-dev.mjs up      build, start detached, wait until healthy
//   node infra/scripts/compose-dev.mjs down    stop and remove containers (keeps the pgdata volume)
//   node infra/scripts/compose-dev.mjs <args>  any other docker compose arguments (ps, logs -f, ...)
//
// Add --apps to any command to use infra/compose/docker-compose.apps.yml instead, which includes
// the dev stack plus the web, api, engine and sandbox containers (BUILD_PLAN T0.5). Add --demo as
// well to layer infra/demo/phase-2/docker-compose.demo.yml on top (the Phase 2 demo's HTTPS stub).
// Add --fake-models (implies --apps) to layer infra/demo/phase-3/docker-compose.demo.yml: the
// deterministic fake model providers for offline demos without provider keys (D-126).
// With --apps, the dev key that seals connection credentials (D-111) is created when missing.
//
// The repository root .env (if present) is loaded into the environment first, so the port and
// password overrides documented in .env.example apply to compose interpolation. Variables already
// set in the shell win over .env.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const envFile = resolve(root, '.env');

if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

/** Reads a compose interpolation variable (shell env, then .env), with the compose default. */
const setting = (name, fallback) => process.env[name] || fallback;
const say = (message) => process.stdout.write(`${message}\n`);
const fail = (message) => process.stderr.write(`${message}\n`);

const argv = process.argv.slice(2);
const withDemo = argv.includes('--demo');
const withFakeModels = argv.includes('--fake-models');
const withApps = withDemo || withFakeModels || argv.includes('--apps');
const composeFile = resolve(
  root,
  'infra',
  'compose',
  withApps ? 'docker-compose.apps.yml' : 'docker-compose.dev.yml',
);
const composeFiles = ['-f', composeFile];
if (withDemo) {
  composeFiles.push('-f', resolve(root, 'infra', 'demo', 'phase-2', 'docker-compose.demo.yml'));
}
if (withFakeModels) {
  composeFiles.push('-f', resolve(root, 'infra', 'demo', 'phase-3', 'docker-compose.demo.yml'));
}
const [command = 'up', ...rest] = argv.filter(
  (arg) => arg !== '--apps' && arg !== '--demo' && arg !== '--fake-models',
);

// D-111: the engine container mounts this file; without it Docker would create a directory there.
// Dev only (gitignored); `pnpm db:seed` uses the same file to seal the seeded connections.
const devKek = resolve(root, 'infra', 'compose', 'secrets', 'dev-kek');
if (withApps && !existsSync(devKek)) {
  mkdirSync(dirname(devKek), { recursive: true });
  // Readable by the engine's unprivileged user through the bind mount; a dev-only key.
  writeFileSync(devKek, `${randomBytes(32).toString('base64')}\n`, { flag: 'wx', mode: 0o644 });
  say(`Created the dev key ${devKek}`);
}
const args =
  command === 'up'
    ? ['up', '--detach', '--build', '--wait', '--wait-timeout', '180', ...rest]
    : [command, ...rest];

const result = spawnSync('docker', ['compose', ...composeFiles, ...args], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});

if (result.error) {
  fail(`Could not run docker compose: ${result.error.message}`);
  fail('Is Docker Desktop (or Docker Engine with the compose plugin) running?');
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

if (command === 'up') {
  // The collector image has no shell, so compose cannot health-check it; poll its health endpoint.
  const port = setting('OTEL_HEALTH_PORT', '13133');
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + 30_000;
  let healthy = false;
  while (!healthy && Date.now() < deadline) {
    try {
      healthy = (await fetch(url)).ok;
    } catch {
      // not listening yet
    }
    if (!healthy) await new Promise((r) => setTimeout(r, 500));
  }
  if (!healthy) {
    fail(`OTel collector did not become healthy at ${url}`);
    process.exit(1);
  }
  const pgPort = setting('POSTGRES_PORT', '5432');
  const jaegerPort = setting('JAEGER_UI_PORT', '16686');
  say(
    `Dev infrastructure ready: postgres 127.0.0.1:${pgPort}, OTLP 127.0.0.1:${setting('OTEL_GRPC_PORT', '4317')} (gRPC) / ${setting('OTEL_HTTP_PORT', '4318')} (HTTP), Jaeger UI http://localhost:${jaegerPort}`,
  );
  if (withApps) {
    const health = [
      ['web', setting('WEB_HOST_PORT', '3000')],
      ['api', setting('API_HOST_PORT', '3001')],
      ['engine', setting('ENGINE_HOST_PORT', '3002')],
    ].map(([name, port]) => `${name} http://localhost:${port}/health`);
    // The sandbox is reachable only from the engine on sandbox_net (SEC-05); --wait checked it.
    say(`Apps ready: ${health.join(', ')}, sandbox (internal only)`);
  }
}
