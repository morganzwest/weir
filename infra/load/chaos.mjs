#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: standalone runner, not a Turborepo task
// Chaos test (BUILD_PLAN T8.3, NFR-04, FR-71): starts 200 runs of "Load: chaos" at once through
// POST /v1/events, then kills engine containers with SIGKILL (no graceful shutdown) while they
// run: one replica at a time, and once every replica together. Killed containers are started
// again after a pause. When every run has finished it asserts that each event started exactly
// one run, every run completed, every step was checkpointed exactly once (one completed step row
// with its output, one step.completed ledger entry) with one run.started and one run.completed
// per run, and that POST /v1/ledger/verify finds no failure in the workspace chain.
//
// Usage: node infra/load/chaos.mjs [--runs 200] [--kills 10] [--interval 4] [--down-for 2]
//                                 [--timeout 900]
// Needs the load stack and its setup (node infra/load/run.mjs up setup). Writes
// infra/load/.out/chaos.json and exits 1 when the verdict fails.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  API_URL,
  api,
  engineContainers,
  fail,
  literal,
  OUT_DIR,
  run,
  say,
  setup,
  sleep,
  sql,
} from './lib/stack.mjs';
import { chaosVerdict } from './lib/verdict.mjs';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '200' },
    kills: { type: 'string', default: '10' },
    interval: { type: 'string', default: '4' },
    'down-for': { type: 'string', default: '2' },
    timeout: { type: 'string', default: '900' },
  },
});
const RUNS = Number(values.runs);
const KILLS = Number(values.kills);
const INTERVAL_MS = Number(values.interval) * 1000;
const DOWN_MS = Number(values['down-for']) * 1000;
const TIMEOUT_MS = Number(values.timeout) * 1000;
const STEPS_PER_RUN = 5; // packages/core/src/seed/load-test.ts LOAD_STEP_COUNTS.chaos
const FLOW = 'Load: chaos';
const TERMINAL = ['completed', 'failed', 'cancelled', 'rejected'];

const { workspaceId } = setup();
const engines = engineContainers();
if (engines.length === 0) fail('No engine containers in the load stack: run "run.mjs up" first.');
say(`Engines: ${engines.join(', ')}; API ${API_URL}`);

// 1. Publish the events, 25 in flight at a time, as fast as the API takes them.
const started = new Date();
const eventIds = [];
let next = 0;
async function publisher() {
  while (next < RUNS) {
    const i = next++;
    const res = await api('/v1/events', {
      method: 'POST',
      body: { name: 'load.chaos.requested', data: { ref: `CH-${i}`, n: i } },
    });
    if (res.status !== 202 || res.body?.runs?.length !== 1) {
      fail(`event ${i} was not accepted with one run: ${res.status}`);
    }
    eventIds.push(res.body.event.id);
  }
}
await Promise.all(Array.from({ length: 25 }, publisher));
say(`Published ${eventIds.length} events in ${Date.now() - started.getTime()} ms`);

const runsQuery = () =>
  sql(`select r.id, r.event_id as "eventId", r.status from runs r join flows f on f.id = r.flow_id
        where r.workspace_id = ${literal(workspaceId)} and f.name = ${literal(FLOW)}
          and r.created_at >= ${literal(started.toISOString())}`);
const progress = () => {
  const runs = runsQuery();
  const byStatus = {};
  for (const r of runs) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  return { runs, byStatus, done: runs.filter((r) => TERMINAL.includes(r.status)).length };
};

// 2. Kill engines while the runs are in flight. Kill k targets one replica in turn.
//    The first kill comes at once, while the first steps run; with the flow's 20 s delay the
//    later kills land on sleeping and waking runs. The fourth (about 20 s in, as the delays end)
//    takes every replica down together. Kills stop once every run has finished.
const kills = [];
const everyone = Math.min(3, KILLS - 1);
for (let k = 0; k < KILLS; k++) {
  if (k > 0) await sleep(INTERVAL_MS);
  const state = progress();
  if (state.done === RUNS) break;
  const targets = k === everyone ? engines : [engines[k % engines.length]];
  say(`Kill ${k + 1}/${KILLS}: ${targets.join(', ')} (runs ${JSON.stringify(state.byStatus)})`);
  run('docker', ['kill', '--signal', 'KILL', ...targets], { capture: true });
  kills.push({ at: new Date().toISOString(), targets, before: state.byStatus });
  await sleep(DOWN_MS);
  run('docker', ['start', ...targets], { capture: true });
}

// 3. Wait for every run to finish.
const deadline = Date.now() + TIMEOUT_MS;
let state = progress();
while (state.done < RUNS && Date.now() < deadline) {
  await sleep(3000);
  state = progress();
  say(`Waiting: ${state.done}/${RUNS} finished ${JSON.stringify(state.byStatus)}`);
}
const finishedMs = Date.now() - started.getTime();

// 4. Evidence and verdict.
const runIds = state.runs.map((r) => r.id);
const inRuns = runIds.length ? runIds.map(literal).join(',') : "''";
const steps =
  sql(`select run_id as "runId", node_id as "nodeId", status, output is not null as "hasOutput",
                          attempt
                     from steps where run_id in (${inRuns})`);
const ledger = sql(`select coalesce(payload->>'runId', subject->>'id') as "runId", type,
                           payload->>'nodeId' as "nodeId", count(*)::int as n
                      from ledger_entries
                     where workspace_id = ${literal(workspaceId)}
                       and type in ('run.started', 'run.completed', 'run.failed', 'step.completed', 'step.retry')
                       and coalesce(payload->>'runId', subject->>'id') in (${inRuns})
                     group by 1, 2, 3`);
const verify = await api('/v1/ledger/verify', { method: 'POST' });
const verification = verify.status === 200 ? verify.body : null;
const verdict = chaosVerdict({
  eventIds,
  stepsPerRun: STEPS_PER_RUN,
  runs: state.runs,
  steps,
  ledger,
  verification,
});
const durations = sql(`select percentile_cont(0.5) within group (order by ms) as p50,
                              percentile_cont(0.95) within group (order by ms) as p95,
                              max(ms) as max
                         from (select extract(epoch from ended_at - created_at) * 1000 as ms
                                 from runs where id in (${inRuns}) and ended_at is not null) d`)[0];
const result = {
  startedAt: started.toISOString(),
  runs: RUNS,
  engines,
  kills,
  finishedMs,
  byStatus: state.byStatus,
  runDurationMs: durations,
  stepsWithLaterAttempt: steps.filter((s) => s.attempt > 1).length,
  verification,
  verdict,
};
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, 'chaos.json'), `${JSON.stringify(result, null, 2)}\n`);
say(`Verdict: ${verdict.ok ? 'PASS' : 'FAIL'} ${JSON.stringify(verdict.totals)}`);
for (const failure of verdict.failures) say(`  ${failure}`);
process.exit(verdict.ok ? 0 : 1);
