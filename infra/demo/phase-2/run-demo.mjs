#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: standalone demo script, not a Turborepo task
// Phase 2 demo runner (infra/demo/phase-2/README.md). Drives the containerised stack started with
// `node infra/scripts/compose-dev.mjs up --demo` and seeded with
// `pnpm db:seed -- --demo-stub https://stub.weir.test:8443`, and prints the evidence:
//
//   happy     code, HTTP and record steps with checkpoints; the HTTP step fails twice and retries;
//             the emit starts the follow-up flow in the same correlation (chain)
//   failing   a run whose HTTP step exhausts its retries (for "Retry from failed step" in the UI)
//   loop      two flows that trigger each other until the gateway blocks the hop limit
//   crash     docker kill of the engine while the HTTP step waits for its answer; after a restart
//             the run completes and no step executed twice (attempts, connector records)
//
// Usage: node infra/demo/phase-2/run-demo.mjs [happy|failing|loop|crash ...] (default: all four)
// Needs: docker, pnpm, the stack on its default ports. Reads the database as the bootstrap
// superuser through `docker exec` (evidence only; the demo itself goes through the public API).

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');
const API = process.env.DEMO_API_URL ?? 'http://127.0.0.1:3001';
const STUB = process.env.DEMO_STUB_ADMIN_URL ?? 'https://127.0.0.1:8443';
const PG = process.env.DEMO_PG_CONTAINER ?? 'weir-dev-postgres-1';
const ENGINE = process.env.DEMO_ENGINE_CONTAINER ?? 'weir-dev-engine-1';
const OWNER = process.env.SEED_OWNER_EMAIL ?? 'morgan.west@nqg.example';
const WORKSPACE = 'Arvel Apartments';
const ca = readFileSync(join(here, '.certs', 'ca.crt'));

const say = (line = '') => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** Rows of a read-only query as JSON objects. */
function sql(query) {
  const out = execFileSync(
    'docker',
    ['exec', '-i', PG, 'psql', '-U', 'postgres', '-d', 'weir', '-At', '-v', 'ON_ERROR_STOP=1'],
    { input: `select coalesce(json_agg(q), '[]') from (${query}) q;`, encoding: 'utf8' },
  );
  return JSON.parse(out.trim() || '[]');
}

function stub(path, method = 'GET') {
  return new Promise((resolvePromise, reject) => {
    const url = new URL(path, STUB);
    const req = request(url, { method, ca, servername: 'localhost' }, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
      });
      res.on('end', () => resolvePromise(JSON.parse(body || 'null')));
    });
    req.on('error', reject);
    req.end();
  });
}

function createKey() {
  // No spaces in the arguments: Windows needs a shell to run pnpm. The key lands in the owner's
  // primary workspace, Arvel Apartments.
  const out = execFileSync(
    'pnpm',
    [
      '--filter',
      '@weir/core',
      'key:create',
      '--',
      '--email',
      OWNER,
      '--name',
      `phase-2-demo-${Date.now().toString(36)}`,
      '--expires',
      '30',
    ],
    { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' },
  );
  const secret = out.split(/\r?\n/).find((line) => /^cdt_[0-9a-z]{40}$/.test(line.trim()));
  if (!secret) throw new Error('key:create printed no key');
  return secret.trim();
}

let secret;
async function publish(name, data) {
  secret ??= createKey();
  const res = await fetch(`${API}/v1/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name, data }),
  });
  const body = await res.json();
  if (res.status !== 202) throw new Error(`event refused: ${res.status} ${JSON.stringify(body)}`);
  return body;
}

async function until(what, check, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
}

const run = (id) =>
  sql(
    `select r.id, f.name as flow, r.status, r.hop, r.error, r.resumes, r.correlation_id from runs r join flows f on f.id = r.flow_id where r.id = ${literal(id)}`,
  )[0];
const steps = (runId) =>
  sql(
    `select node_id, name, type, status, attempt, first_attempt, memoised from steps where run_id = ${literal(runId)} order by started_at, node_id`,
  );
const ledger = (runId) =>
  sql(
    `select type, count(*)::int as n from ledger_entries where subject->>'id' = ${literal(runId)} or payload->>'runId' = ${literal(runId)} group by type order by type`,
  );
const table = (rows) => {
  for (const row of rows) say(`    ${JSON.stringify(row)}`);
};
const terminal = (status) => ['completed', 'failed', 'cancelled', 'rejected'].includes(status);

async function bookingRun(data) {
  const accepted = await publish('demo.booking.received', data);
  const runId = accepted.runs[0]?.id;
  if (!runId) throw new Error('the event started no run: is the demo flow seeded and published?');
  say(
    `  event ${accepted.event.id} (correlation ${accepted.event.correlationId}) started ${runId}`,
  );
  return { eventId: accepted.event.id, correlationId: accepted.event.correlationId, runId };
}

async function happy() {
  say('== happy: code, HTTP and record steps, a failing HTTP step that retries, chain via emit');
  await stub('/admin/reset', 'POST');
  const { runId, correlationId } = await bookingRun({
    reservationId: 'AA-24811',
    conversationId: 'conv_demo_happy',
    failFirst: 2,
  });
  const done = await until('the run to finish', () => {
    const r = run(runId);
    return terminal(r?.status) && r;
  });
  say(`  run: ${JSON.stringify(done)}`);
  say('  steps (checkpoints):');
  table(steps(runId));
  say('  ledger entries of the run:');
  table(ledger(runId));
  say('  stub requests (the HTTP step and weir.fetch):');
  table(
    (await stub('/admin/requests')).map(({ method, path, idempotencyKey, status, replayed }) => ({
      method,
      path,
      idempotencyKey,
      status,
      replayed,
    })),
  );
  const chained = await until('the follow-up run', () => {
    const rows = sql(
      `select r.id, f.name as flow, r.status, r.hop from runs r join flows f on f.id = r.flow_id where r.correlation_id = ${literal(correlationId)} and r.id <> ${literal(runId)}`,
    );
    return rows.length > 0 && rows.every((r) => terminal(r.status)) && rows;
  });
  say('  runs started by the emit (same correlation):');
  table(chained);
  for (const r of chained) table(steps(r.id));
  say(
    `  emitted events: ${JSON.stringify(sql(`select id, name, hop, causation_id, meta from events where correlation_id = ${literal(correlationId)} and hop > 0`))}`,
  );
}

async function failing() {
  say('== failing: the HTTP step exhausts its retries (retry it from the Run page)');
  await stub('/admin/reset', 'POST');
  const { runId } = await bookingRun({
    reservationId: 'AA-24847',
    conversationId: 'conv_demo_retry',
    failFirst: 4,
  });
  const done = await until('the run to fail', () => {
    const r = run(runId);
    return terminal(r?.status) && r;
  });
  say(`  run: ${JSON.stringify(done)}`);
  table(steps(runId));
  say(`FAILED_RUN_ID=${runId}`);
}

async function loop() {
  say('== loop: two flows trigger each other until the gateway blocks the hop limit');
  const accepted = await publish('demo.loop.ping', { round: '1' });
  const correlationId = accepted.event.correlationId;
  const runs = await until(
    'the loop to stop',
    () => {
      const rows = sql(
        `select r.id, f.name as flow, r.status, r.hop, r.error from runs r join flows f on f.id = r.flow_id where r.correlation_id = ${literal(correlationId)} order by r.hop`,
      );
      return (
        rows.some((r) => r.status === 'failed') && rows.every((r) => terminal(r.status)) && rows
      );
    },
    120_000,
  );
  table(runs);
  say(
    `  blocked events: ${JSON.stringify(sql(`select name, hop, status, reason from events where correlation_id = ${literal(correlationId)} and status = 'blocked'`))}`,
  );
  const limit = sql(
    `select p.max_hops from policies p join workspaces w on w.id = p.workspace_id where w.name = ${literal(WORKSPACE)}`,
  )[0];
  say(`  workspace policy max_hops: ${limit?.max_hops}`);
}

async function crash() {
  say('== crash: kill the engine while the HTTP step waits for its answer, restart, finish');
  await stub('/admin/reset', 'POST');
  const { runId } = await bookingRun({
    reservationId: 'AA-24866',
    conversationId: 'conv_demo_crash',
    delayMs: 20000,
  });
  await until('the HTTP step to be running', () => {
    const step = steps(runId).find((s) => s.node_id === 'n4');
    return step?.status === 'running' && step;
  });
  // Wait until the request reached the stub (it stores the booking, then holds the answer back).
  for (let i = 0; i < 60; i += 1) {
    const effects = await stub('/admin/effects');
    if (effects.some((e) => e.idempotencyKey.startsWith(`${runId}:n4:`))) break;
    await sleep(500);
  }
  say(`  steps before the kill: ${JSON.stringify(steps(runId))}`);
  execFileSync('docker', ['kill', ENGINE], { encoding: 'utf8' });
  say(`  docker kill ${ENGINE} at ${new Date().toISOString()}`);
  await sleep(3000);
  execFileSync('docker', ['start', ENGINE], { encoding: 'utf8' });
  say(`  docker start ${ENGINE} at ${new Date().toISOString()}`);
  const started = Date.now();
  const done = await until(
    'the run to finish after the restart',
    () => {
      const r = run(runId);
      return terminal(r?.status) && r;
    },
    420_000,
  );
  say(`  run finished ${Math.round((Date.now() - started) / 1000)} s after the restart:`);
  say(`  run: ${JSON.stringify(done)}`);
  say('  steps (every attempt = 1: no step executed a second attempt):');
  table(steps(runId));
  say('  step.completed per node (exactly one each):');
  table(
    sql(
      `select subject->>'nodeId' as node, payload->>'nodeId' as node_id, count(*)::int as n from ledger_entries where type = 'step.completed' and (subject->>'runId' = ${literal(runId)} or payload->>'runId' = ${literal(runId)}) group by 1, 2 order by 2`,
    ),
  );
  say('  ledger entries of the run:');
  table(ledger(runId));
  const requests = (await stub('/admin/requests')).filter((r) => r.path === '/v1/bookings');
  say(
    '  stub: booking requests (same Idempotency-Key, the repeat answered from the stored effect):',
  );
  table(requests);
  say('  stub: booking effects (one):');
  table(await stub('/admin/effects'));
  say('  webchat messages for this run (one per side-effect key):');
  table(
    sql(
      `select conversation_id, node_id, idempotency_key, count(*) over ()::int as total from conversation_messages where run_id = ${literal(runId)}`,
    ),
  );
  say('  events emitted by this run (one):');
  table(
    sql(
      `select id, name, hop, idempotency_key from events where meta->>'fromRun' = ${literal(runId)}`,
    ),
  );
}

const scenarios = { happy, failing, loop, crash };
const chosen = process.argv.slice(2);
for (const name of chosen.length > 0 ? chosen : Object.keys(scenarios)) {
  const scenario = scenarios[name];
  if (!scenario) throw new Error(`unknown scenario ${name}`);
  await scenario();
  say();
}
