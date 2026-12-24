#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: standalone runner, not a Turborepo task
// Load and chaos runner (BUILD_PLAN T8.3, infra/load/README.md). Steps, in order when several are
// given (default: all of them):
//
//   up       fresh `weir-load` stack (Postgres on tmpfs): build, start postgres, api, two
//            engines and the sandbox, migrate, seed the reference tenant with fake models
//   setup    `load:setup`: the "Load test" workspace, its flows, raised rate limits, an API key
//            (infra/compose/secrets/load-test.json, never printed)
//   nfr-01   k6 infra/load/k6/nfr-01-gateway.js (50 events/s, p95 < 150 ms)
//   nfr-02   k6 infra/load/k6/nfr-02-steps.js, then the checkpoint to next step gaps from Postgres
//            (p95 < 250 ms)
//   chaos    node infra/load/chaos.mjs (200 runs, engines killed, exactly-once verdict)
//   down     stop and remove the stack
//
// Options: --no-build (reuse the :load images), --duration <k6 duration> for nfr-01 and nfr-02.
// Results: infra/load/.out/*.json (gitignored); docs/perf/results.md records a run by hand.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pnpmCommand } from '../scripts/pnpm-command.mjs';
import {
  compose,
  fail,
  literal,
  NETWORK,
  OUT_DIR,
  PORTS,
  root,
  run,
  SETUP_FILE,
  say,
  setup,
  sleep,
  sql,
} from './lib/stack.mjs';
import { percentile } from './lib/verdict.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'no-build': { type: 'boolean', default: false },
    duration: { type: 'string' },
  },
});
const STEPS = ['up', 'setup', 'nfr-01', 'nfr-02', 'chaos', 'down'];
const wanted = positionals.length > 0 ? positionals : STEPS.filter((s) => s !== 'down');
for (const step of wanted) if (!STEPS.includes(step)) fail(`Unknown step ${step}.`);

const db = process.env.POSTGRES_DB || 'weir';
const stackEnv = {
  ...process.env,
  NODE_ENV: 'development',
  DATABASE_URL: `postgres://weir_app:${process.env.WEIR_APP_PASSWORD || 'weir_app'}@127.0.0.1:${PORTS.POSTGRES_PORT}/${db}`,
  DATABASE_OWNER_URL: `postgres://weir_owner:${process.env.WEIR_OWNER_PASSWORD || 'weir_owner'}@127.0.0.1:${PORTS.POSTGRES_PORT}/${db}`,
  WEIR_MODEL_PROVIDERS: 'fake',
  WEIR_KEK_LOCAL_FILE: resolve(root, 'infra', 'compose', 'secrets', 'dev-kek'),
};

const pnpm = pnpmCommand();
const runPnpm = (args) => {
  if (!pnpm) fail('pnpm not found.');
  return run(pnpm.command, [...pnpm.prefix, ...args], { env: stackEnv }).status;
};

mkdirSync(OUT_DIR, { recursive: true });
const record = (name, data) =>
  writeFileSync(join(OUT_DIR, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);

function k6(script, extraEnv) {
  const { apiKey } = setup();
  const args = [
    'run',
    '--rm',
    '--network',
    NETWORK,
    '-v',
    `${resolve(root, 'infra', 'load', 'k6')}:/scripts:ro`,
    '-v',
    `${OUT_DIR}:/out`,
    '-e',
    'API_URL=http://api:3001',
    // Passed by name only, so the key is not on the docker command line.
    '-e',
    'API_KEY',
    ...Object.entries(extraEnv).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    'grafana/k6:latest',
    'run',
    '--quiet',
    `/scripts/${script}`,
  ];
  return run('docker', args, { env: { ...process.env, API_KEY: apiKey } }).status;
}

for (const step of wanted) {
  say(`== ${step}`);
  if (step === 'up') {
    compose(['down', '--remove-orphans', '--volumes']);
    const up = ['up', '--detach', '--wait', '--wait-timeout', '300'];
    if (!values['no-build']) up.push('--build');
    if (compose([...up, 'postgres', 'api', 'engine', 'sandbox']).status !== 0) {
      fail('docker compose up failed.');
    }
    if (runPnpm(['db:migrate']) !== 0) fail('db:migrate failed.');
    if (runPnpm(['db:seed']) !== 0) fail('db:seed failed.');
  }

  if (step === 'setup') {
    if (runPnpm(['--filter', '@weir/core', 'load:setup', '--', '--out', SETUP_FILE]) !== 0) {
      fail('load:setup failed.');
    }
  }

  if (step === 'nfr-01') {
    const status = k6('nfr-01-gateway.js', {
      RATE: '50',
      DURATION: values.duration ?? '5m',
    });
    say(`k6 NFR-01 exit ${status} (thresholds ${status === 0 ? 'passed' : 'FAILED'})`);
  }

  if (step === 'nfr-02') {
    const { workspaceId } = setup();
    const since = new Date().toISOString();
    const status = k6('nfr-02-steps.js', { RATE: '20', DURATION: values.duration ?? '2m' });
    say(`k6 NFR-02 driver exit ${status}`);
    const runsOf = `select r.id from runs r join flows f on f.id = r.flow_id
                     where r.workspace_id = ${literal(workspaceId)} and f.name = 'Load: step chain'
                       and r.created_at >= ${literal(since)}`;
    for (let i = 0; i < 200; i++) {
      const [open] = sql(
        `select count(*)::int as n from runs where id in (${runsOf}) and status not in ('completed','failed','cancelled','rejected')`,
      );
      if (open.n === 0) break;
      say(`Waiting for ${open.n} chain runs`);
      await sleep(3000);
    }
    const gaps = sql(`select extract(epoch from s.started_at - s.prev_end) * 1000 as ms
                        from (select started_at, lag(ended_at) over (partition by run_id order by started_at, node_id) as prev_end
                                from steps where run_id in (${runsOf})) s
                       where s.prev_end is not null`).map((r) => Number(r.ms));
    const admission = sql(`select extract(epoch from min(s.started_at) - r.created_at) * 1000 as ms
                             from runs r join steps s on s.run_id = r.id
                            where r.id in (${runsOf}) group by r.id, r.created_at`).map((r) =>
      Number(r.ms),
    );
    const [statuses] = sql(`select json_object_agg(status, n) as s from
                              (select status, count(*)::int as n from runs where id in (${runsOf}) group by status) x`);
    const stats = (v) => ({
      n: v.length,
      p50: percentile(v, 50),
      p95: percentile(v, 95),
      p99: percentile(v, 99),
      max: v.length ? Math.max(...v) : null,
    });
    const result = {
      runs: statuses?.s ?? {},
      checkpointToNextStepMs: stats(gaps),
      eventToFirstStepMs: stats(admission),
      pass: gaps.length > 0 && (percentile(gaps, 95) ?? Infinity) < 250,
    };
    record('nfr-02-gaps', result);
    say(`NFR-02 ${result.pass ? 'PASS' : 'FAIL'}: ${JSON.stringify(result)}`);
  }

  if (step === 'chaos') {
    const status = run(process.execPath, [join(root, 'infra', 'load', 'chaos.mjs')]).status;
    say(`chaos exit ${status}`);
  }

  if (step === 'down') compose(['down', '--remove-orphans', '--volumes']);
}
