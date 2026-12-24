#!/usr/bin/env node
// Validates the observability kit locally (T8.1, D-176). Nothing is sent outside this machine.
//   node infra/observability/validate.mjs           static checks (no containers kept running)
//   node infra/observability/validate.mjs --live    also runs the production collector config
//                                                   against a local LGTM backend and checks data
//   --keep   leave the --live stack running (Grafana http://127.0.0.1:13000, admin/admin)
//
// Static: dashboards generated and consistent, metric catalogue matches the code, alert rules
// tested with promtool, both production collector configs pass `otelcol validate`.
// Live (docker-compose.observability-test.yml): the collector reads Postgres and host metrics and
// derives span metrics, the smoke emitter sends the apps' metrics, backup.sh's report_success
// pushes the backup time, then every catalogued series must exist in Prometheus, every dashboard
// query must run and return data, and every dashboard must import into Grafana.

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const live = process.argv.includes('--live');
const keep = process.argv.includes('--keep');
const COLLECTOR_IMAGE = 'otel/opentelemetry-collector-contrib:0.166.0';
const LGTM_IMAGE = 'grafana/otel-lgtm:0.42.0';
const PROMETHEUS = 'http://127.0.0.1:19090';
const GRAFANA = 'http://127.0.0.1:13000';
const COMPOSE = ['compose', '-f', here('./docker-compose.observability-test.yml')];

let failures = 0;
const step = (title) => process.stdout.write(`\n== ${title}\n`);
const fail = (message) => {
  failures++;
  process.stdout.write(`FAIL ${message}\n`);
};
const ok = (message) => process.stdout.write(`ok   ${message}\n`);

function run(cmd, args, { quiet = false, env } = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    env: { ...process.env, MSYS_NO_PATHCONV: '1', ...env },
  });
  if (!quiet || result.status !== 0) process.stdout.write(result.stdout + result.stderr);
  return result.status === 0;
}

step('dashboards, catalogue and rules (node --test)');
if (run(process.execPath, ['--test', here('./tests/observability.test.mjs')], { quiet: true })) {
  ok('static checks');
} else fail('static checks');

step('collector configs (otelcol validate)');
for (const config of ['otel-collector.yaml', 'otel-collector.otlp.yaml']) {
  const valid = run(
    'docker',
    [
      'run',
      '--rm',
      '-e',
      'OTEL_BACKEND_ENDPOINT=http://backend.invalid:4318',
      '-e',
      'WEIR_MONITOR_PASSWORD=validate',
      '-v',
      `${here('../compose')}:/cfg:ro`,
      COLLECTOR_IMAGE,
      'validate',
      `--config=/cfg/${config}`,
    ],
    { quiet: true },
  );
  if (valid) ok(config);
  else fail(config);
}

step('alert rules (promtool check and test)');
if (
  run(
    'docker',
    [
      'run',
      '--rm',
      '--entrypoint',
      'sh',
      '-v',
      `${here('./alerts')}:/rules:ro`,
      '-w',
      '/rules',
      LGTM_IMAGE,
      '-c',
      '/otel-lgtm/prometheus/promtool check rules weir.rules.yml && /otel-lgtm/prometheus/promtool test rules weir.rules.test.yml',
    ],
    { quiet: true },
  )
) {
  ok('weir.rules.yml');
} else fail('weir.rules.yml');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(url, label, timeoutMs = 180_000, init = undefined) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      if ((await fetch(url, init)).ok) return true;
    } catch {}
    await sleep(2000);
  }
  fail(`${label} did not come up`);
  return false;
}

async function query(expr) {
  const url = new URL('/api/v1/query', PROMETHEUS);
  url.searchParams.set('query', expr);
  const body = await (await fetch(url)).json();
  if (body.status !== 'success') throw new Error(body.error ?? 'query failed');
  return body.data.result;
}

/** Dashboard variables replaced the way Grafana would with "All" selected. */
const substitute = (expr) =>
  expr
    .replaceAll('$__rate_interval', '2m')
    .replaceAll('$__range', '1h')
    .replace(/=~"\$[a-z]+"/g, '=~".*"');

async function liveChecks() {
  step('live: start collector, Postgres and LGTM');
  if (!run('docker', [...COMPOSE, 'up', '-d', '--wait', 'postgres'], { quiet: true })) {
    return fail('compose up postgres');
  }
  // A table, so the receiver has per-table series to report.
  run(
    'docker',
    [
      ...COMPOSE,
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'weir',
      '-c',
      'CREATE TABLE IF NOT EXISTS obs_smoke (id int); INSERT INTO obs_smoke VALUES (1);',
    ],
    { quiet: true },
  );
  if (!run('docker', [...COMPOSE, 'up', '-d'], { quiet: true })) return fail('compose up');
  if (!(await waitFor(`${PROMETHEUS}/-/ready`, 'Prometheus'))) return;
  if (!(await waitFor(`${GRAFANA}/api/health`, 'Grafana'))) return;
  // An empty OTLP export: 200 once the collector's receiver is up.
  const emptyExport = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"resourceMetrics":[]}',
  };
  if (!(await waitFor('http://127.0.0.1:14318/v1/metrics', 'collector', 60_000, emptyExport)))
    return;

  step('live: smoke telemetry and the backup report');
  if (
    !run(process.execPath, [here('./smoke/emit.mjs'), 'http://127.0.0.1:14318', '16', '5000'], {
      quiet: true,
    })
  ) {
    fail('smoke emitter');
  } else ok('smoke emitter sent 16 ticks');
  // backup.sh's own report_success, run in the Postgres image on the stack's network.
  const reported = run('docker', [
    ...COMPOSE,
    'run',
    '--rm',
    '--no-deps',
    '-T',
    '-v',
    `${here('../compose/walg')}:/opt/walg:ro`,
    '--entrypoint',
    'bash',
    'postgres',
    '-c',
    'source <(sed -n "/^log() {/,/^}/p;/^report_success() {/,/^}/p" /opt/walg/backup.sh) && report_success',
  ]);
  if (reported) ok('backup.sh report_success');
  else fail('backup.sh report_success');
  // Postgres and host metrics are scraped every 60 s, span metrics flushed every 60 s.
  await sleep(70_000);

  step('live: every catalogued series reaches the backend');
  const catalogue = JSON.parse(readFileSync(here('./metrics.json'), 'utf8')).metrics;
  for (const m of catalogue) {
    const name = m.kind === 'histogram' ? `${m.name}_count` : m.name;
    try {
      const result = await query(`${name}{deployment_environment="local-test"}`);
      if (result.length > 0) ok(`${name} (${result.length} series)`);
      else fail(`${name}: no series`);
    } catch (error) {
      fail(`${name}: ${error.message}`);
    }
  }

  step('live: every dashboard query runs and returns data');
  const boards = ['gateway', 'engine', 'queues', 'providers', 'postgres'].map((n) => ({
    n,
    json: JSON.parse(readFileSync(here(`./dashboards/${n}.json`), 'utf8')),
  }));
  for (const { n, json } of boards) {
    for (const p of json.panels.filter((p) => p.targets)) {
      for (const t of p.targets) {
        try {
          const result = await query(substitute(t.expr));
          if (result.length > 0) ok(`${n}: ${p.title} [${t.refId}]`);
          else fail(`${n}: ${p.title} [${t.refId}] returned nothing`);
        } catch (error) {
          fail(`${n}: ${p.title} [${t.refId}]: ${error.message}`);
        }
      }
    }
  }

  step('live: dashboards import into Grafana');
  const auth = `Basic ${Buffer.from('admin:admin').toString('base64')}`;
  for (const { n, json } of boards) {
    const response = await fetch(`${GRAFANA}/api/dashboards/db`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ dashboard: json, overwrite: true }),
    });
    if (response.ok) ok(`${n} imported`);
    else fail(`${n}: HTTP ${response.status} ${await response.text()}`);
  }
  const search = await (
    await fetch(`${GRAFANA}/api/search?tag=weir`, { headers: { authorization: auth } })
  ).json();
  if (search.length === boards.length) ok(`${search.length} dashboards tagged weir`);
  else fail(`expected ${boards.length} weir dashboards, found ${search.length}`);

  step('live: collector log');
  const logs = execFileSync('docker', [...COMPOSE, 'logs', 'otel-collector'], { encoding: 'utf8' });
  const errors = logs.split('\n').filter((l) => /\terror\t/.test(l));
  if (errors.length === 0) ok('no errors in the collector log');
  else fail(`collector logged ${errors.length} errors, first: ${errors[0]}`);
}

if (live) {
  try {
    await liveChecks();
  } finally {
    if (!keep) run('docker', [...COMPOSE, 'down', '-v'], { quiet: true });
  }
}

process.stdout.write(`\n${failures === 0 ? 'PASS' : `FAIL (${failures})`}\n`);
process.exit(failures === 0 ? 0 : 1);
