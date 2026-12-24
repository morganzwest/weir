// The `weir-load` compose project (infra/load/docker-compose.load.yml) and small helpers the
// runner and the chaos script share: docker compose, psql as the bootstrap superuser (evidence
// only; all traffic goes through the public API), the setup file and the public API.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const OUT_DIR = resolve(root, 'infra', 'load', '.out');
export const SETUP_FILE = resolve(root, 'infra', 'compose', 'secrets', 'load-test.json');
export const PROJECT = 'weir-load';
export const NETWORK = `${PROJECT}_default`;

/** Host ports of the load stack: never the dev (30xx) or gate (33xx) ones. */
export const PORTS = {
  POSTGRES_PORT: '5452',
  WEB_HOST_PORT: '3400',
  API_HOST_PORT: '3401',
  ENGINE_HOST_PORT: '3402',
  OTEL_GRPC_PORT: '4347',
  OTEL_HTTP_PORT: '4348',
  OTEL_HEALTH_PORT: '13153',
  JAEGER_UI_PORT: '16706',
  MAILPIT_SMTP_PORT: '1045',
  MAILPIT_UI_PORT: '8045',
  HIBP_ENABLED: 'false',
};
Object.assign(process.env, PORTS);

export const API_URL = `http://127.0.0.1:${PORTS.API_HOST_PORT}`;

const composeFiles = [
  ['infra', 'compose', 'docker-compose.apps.yml'],
  ['infra', 'demo', 'phase-3', 'docker-compose.demo.yml'],
  ['infra', 'load', 'docker-compose.load.yml'],
].flatMap((parts) => ['-f', resolve(root, ...parts)]);

export const say = (message) => process.stdout.write(`[load] ${message}\n`);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fail(message) {
  process.stderr.write(`[load] ${message}\n`);
  process.exit(1);
}

/** Runs a command without a shell; returns its status (and stdout when `capture`). */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: options.capture ? ['pipe', 'pipe', 'inherit'] : 'inherit',
    input: options.input,
    env: options.env ?? process.env,
    encoding: 'utf8',
    shell: false,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) fail(`${command} failed to start: ${result.error.message}`);
  return { status: result.status ?? 1, stdout: result.stdout ?? '' };
}

export const compose = (args, options) =>
  run('docker', ['compose', '-p', PROJECT, ...composeFiles, ...args], options);

/** Rows of a read-only query, as JSON objects, read as the bootstrap superuser. */
export function sql(query) {
  const { status, stdout } = compose(
    [
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'weir',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    { capture: true, input: `select coalesce(json_agg(q), '[]') from (${query}) q;` },
  );
  if (status !== 0) throw new Error('psql failed');
  return JSON.parse(stdout.trim() || '[]');
}

export const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** { workspaceId, flows, apiKeyId, apiKey } written by `load:setup` (mode 0600, gitignored). */
export function setup() {
  try {
    return JSON.parse(readFileSync(SETUP_FILE, 'utf8'));
  } catch {
    return fail(`No ${SETUP_FILE}: run "node infra/load/run.mjs setup" first.`);
  }
}

/** Engine replica container names of the load project. */
export function engineContainers() {
  const { stdout } = run(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      `label=com.docker.compose.project=${PROJECT}`,
      '--filter',
      'label=com.docker.compose.service=engine',
      '--format',
      '{{.Names}}',
    ],
    { capture: true },
  );
  return stdout.split(/\r?\n/).filter(Boolean).sort();
}

/** POST or GET on the public API with the load key. */
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${setup().apiKey}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
