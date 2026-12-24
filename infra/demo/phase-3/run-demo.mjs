#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: standalone demo script, not a Turborepo task
// Phase 3 demo evidence (infra/demo/phase-3/README.md). Run after the console journey
// (apps/console/demo/phase-3.demo.ts), which writes playground.json to DEMO_EVIDENCE_DIR. Prints:
//
//   playground  the conversation's events, the agent's turns, the run its contract call started
//               (the agent step's decision and the branch the condition took), the follow-up
//               turn and the ledger lines of the correlation
//   secrets     the seeded provider keys are stored sealed: the sealed form, a full database dump
//               and every container's log searched for the plaintext keys
//
// Usage: node infra/demo/phase-3/run-demo.mjs [playground|secrets ...] (default: both)
// Needs: docker and the stack on its default ports. Reads the database as the bootstrap superuser
// through `docker exec` (evidence only; the demo itself goes through the console).

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..', '..');
const PG = process.env.DEMO_PG_CONTAINER ?? 'weir-dev-postgres-1';
const DB = process.env.POSTGRES_DB ?? 'weir';
const EVIDENCE = resolve(root, 'apps', 'web', process.env.DEMO_EVIDENCE_DIR ?? 'test-results-demo');
const CONTAINERS = ['web', 'api', 'engine', 'sandbox', 'postgres'].map((s) => `weir-dev-${s}-1`);
// The keys `pnpm db:seed` connects in fake mode (packages/core/scripts/seed.ts).
const FAKE_KEYS = ['anthropic', 'openai', 'google'].map((p) => `sk-weir-fake-${p}-demo-key`);

const say = (line = '') => process.stdout.write(`${line}\n`);
const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** Rows of a read-only query as JSON objects. */
function sql(query) {
  const out = execFileSync(
    'docker',
    ['exec', '-i', PG, 'psql', '-U', 'postgres', '-d', DB, '-At', '-v', 'ON_ERROR_STOP=1'],
    { input: `select coalesce(json_agg(q), '[]') from (${query}) q;`, encoding: 'utf8' },
  );
  return JSON.parse(out.trim() || '[]');
}

function table(rows) {
  if (rows.length === 0) {
    say('  (none)');
    return;
  }
  for (const row of rows) say(`  ${JSON.stringify(row)}`);
}

function playground() {
  const file = join(EVIDENCE, 'playground.json');
  const { runId, eventId } = JSON.parse(readFileSync(file, 'utf8'));
  say(`== playground (from ${file})`);
  const [run] = sql(
    `select r.id, f.name as flow, r.status, r.correlation_id, r.hop, r.tokens, r.cost_micro_pence
       from runs r join flows f on f.id = r.flow_id where r.id = ${literal(runId)}`,
  );
  if (!run) throw new Error(`run ${runId} not found`);
  const cor = literal(run.correlation_id);

  say('-- events in the correlation (guest messages, the contract call, the blocked call, emits)');
  table(
    sql(`select id, name, status, hop, source->>'kind' as source, source->>'label' as label,
                causation_id, meta->>'viaTurn' as via_turn, reason,
                (select string_agg((c->>'k') || '=' || coalesce(c->>'ok', 'skipped'), ' ')
                   from jsonb_array_elements(checks) c) as checks
           from events where correlation_id = ${cor} order by ts, id`),
  );

  say('-- agent turns in the correlation (no guest words: lengths only)');
  table(
    sql(`select t.id, a.name as agent, t.event_id, t.status, t.action, t.contract_name,
                t.call_event_id, t.reason, jsonb_array_length(t.retrieved) as retrieved,
                (select string_agg(x->>'title', ' | ') from jsonb_array_elements(t.retrieved) x)
                  as retrieved_titles,
                length(t.message) as message_chars, length(t.reply) as reply_chars,
                t.provider, t.model, t.tokens_in, t.tokens_out, t.cost_micro_pence, t.pii_masked
           from agent_turns t join agents a on a.id = t.agent_id
          where t.correlation_id = ${cor} order by t.created_at, t.id`),
  );

  say('-- replies sent to the conversation (who sent each; lengths only)');
  table(
    sql(`select m.id, m.direction, m.turn_id, m.run_id, m.node_id, length(m.body) as chars, m.sent_at
           from conversation_messages m
          where m.conversation_id in (select distinct e.meta->>'conversationId' from events e
                                       where e.correlation_id = ${cor})
          order by m.sent_at`),
  );

  say(`-- the run its contract call started (event ${eventId})`);
  table([run]);
  table(
    sql(`select r.id, f.name as flow, r.status, r.hop, r.event_id from runs r
           join flows f on f.id = r.flow_id where r.correlation_id = ${cor} order by r.created_at`),
  );
  say('-- the steps of every run in the correlation: agent steps decide, conditions branch');
  table(
    sql(`select r.id as run_id, s.node_id, s.name, s.type, s.status, s.port, s.attempt,
                s.output->>'decision' as decision, s.agent->>'model' as model,
                jsonb_array_length(coalesce(s.agent->'retrieved', '[]')) as chunks, s.error
           from steps s join runs r on r.id = s.run_id
          where r.correlation_id = ${cor} order by r.created_at, s.started_at, s.node_id`),
  );

  say('-- ledger lines of the correlation');
  table(
    sql(`select seq, type, actor->>'kind' as actor, summary from ledger_entries
          where correlation_id = ${cor} order by workspace_id, seq`),
  );
  say();
}

function secrets() {
  say('== secrets');
  say('-- provider_credentials as stored (sealed prefix and length only)');
  table(
    sql(`select o.slug, p.provider, p.status, p.key_hint, left(p.encrypted_key, 4) as sealed_prefix,
                length(p.encrypted_key) as sealed_chars
           from provider_credentials p join organisations o on o.id = p.org_id
          order by o.slug, p.provider`),
  );
  const dump = execFileSync(
    'docker',
    ['exec', PG, 'pg_dump', '-U', 'postgres', '-d', DB, '--data-only', '--no-owner'],
    // stderr: pg_dump's notes about circular foreign keys, irrelevant to a search.
    { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  for (const key of FAKE_KEYS) {
    say(
      `  plaintext "${key.slice(0, 16)}…" in a full data dump (${dump.length} chars): ${dump.includes(key) ? 'FOUND' : 'not found'}`,
    );
  }
  for (const name of CONTAINERS) {
    const out = spawnSync('docker', ['logs', name], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 1024,
    });
    const logs = `${out.stdout ?? ''}${out.stderr ?? ''}`;
    const found = FAKE_KEYS.some((key) => logs.includes(key));
    say(`  plaintext keys in docker logs ${name}: ${found ? 'FOUND' : 'not found'}`);
  }
  say();
}

const scenarios = { playground, secrets };
const chosen = process.argv.slice(2);
for (const name of chosen.length ? chosen : Object.keys(scenarios)) {
  const run = scenarios[name];
  if (!run) throw new Error(`Unknown scenario ${name}`);
  run();
}
