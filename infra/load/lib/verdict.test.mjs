// node --test infra/load/lib/verdict.test.mjs
// The chaos verdict (T8.3, NFR-04) must fail on every way a run can be lost or doubled.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chaosVerdict, percentile } from './verdict.mjs';

test('percentile uses the nearest rank', () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(values, 50), 50);
  assert.equal(percentile(values, 95), 95);
  assert.equal(percentile(values, 100), 100);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([], 95), null);
  assert.throws(() => percentile(values, 0), RangeError);
});

/** Two events, two completed runs of two steps each, everything recorded once. */
function healthy() {
  const runs = [
    { id: 'run_a', eventId: 'evt_a', status: 'completed' },
    { id: 'run_b', eventId: 'evt_b', status: 'completed' },
  ];
  const steps = runs.flatMap((r) =>
    ['n2', 'n3'].map((nodeId) => ({ runId: r.id, nodeId, status: 'completed', hasOutput: true })),
  );
  const ledger = runs.flatMap((r) => [
    { runId: r.id, type: 'run.started', nodeId: null, n: 1 },
    { runId: r.id, type: 'run.completed', nodeId: null, n: 1 },
    { runId: r.id, type: 'step.completed', nodeId: 'n2', n: 1 },
    { runId: r.id, type: 'step.completed', nodeId: 'n3', n: 1 },
  ]);
  return {
    eventIds: ['evt_a', 'evt_b'],
    stepsPerRun: 2,
    runs,
    steps,
    ledger,
    verification: { ok: true, count: 12, failures: 0 },
  };
}

test('a clean run passes', () => {
  const verdict = chaosVerdict(healthy());
  assert.equal(verdict.ok, true, verdict.failures.join('\n'));
  assert.deepEqual(verdict.totals, {
    events: 2,
    runs: 2,
    completed: 2,
    steps: 4,
    stepRetries: 0,
    ledgerEntriesVerified: 12,
  });
});

test('a lost run, a doubled run and an unfinished run fail', () => {
  const lost = healthy();
  lost.runs = lost.runs.slice(0, 1);
  assert.match(chaosVerdict(lost).failures.join('\n'), /evt_b started 0 runs/);

  const doubled = healthy();
  doubled.runs.push({ id: 'run_c', eventId: 'evt_a', status: 'completed' });
  assert.match(chaosVerdict(doubled).failures.join('\n'), /evt_a started 2 runs/);

  const stuck = healthy();
  stuck.runs[1] = { ...stuck.runs[1], status: 'running' };
  assert.match(chaosVerdict(stuck).failures.join('\n'), /run_b ended running/);
});

test('a step checkpointed twice or not at all fails', () => {
  const twice = healthy();
  twice.ledger.push({ runId: 'run_a', type: 'step.completed', nodeId: 'n3', n: 1 });
  assert.match(chaosVerdict(twice).failures.join('\n'), /run_a step n3 has 2 step.completed/);

  const missing = healthy();
  missing.steps = missing.steps.filter((s) => !(s.runId === 'run_b' && s.nodeId === 'n3'));
  assert.match(chaosVerdict(missing).failures.join('\n'), /run_b has 1 steps, expected 2/);

  const noOutput = healthy();
  noOutput.steps[0] = { ...noOutput.steps[0], hasOutput: false };
  assert.match(chaosVerdict(noOutput).failures.join('\n'), /without its checkpoint/);

  const finishedTwice = healthy();
  finishedTwice.ledger.push({ runId: 'run_b', type: 'run.completed', nodeId: null, n: 1 });
  assert.match(chaosVerdict(finishedTwice).failures.join('\n'), /run_b has 2 run.completed/);
});

test('a broken or missing ledger verification fails', () => {
  const broken = healthy();
  broken.verification = { ok: false, count: 12, failures: 1 };
  assert.match(chaosVerdict(broken).failures.join('\n'), /verification failed: 1 of 12/);
  const none = healthy();
  none.verification = null;
  assert.match(chaosVerdict(none).failures.join('\n'), /did not run/);
});
