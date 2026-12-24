// Pure helpers of the load and chaos runners (BUILD_PLAN T8.3): percentiles and the chaos verdict.
// Tested by `node --test infra/load/lib/verdict.test.mjs`.

/**
 * Nearest-rank percentile of `values` (0 < p <= 100), or null for no values.
 * @param {readonly number[]} values
 * @param {number} p
 * @returns {number | null}
 */
export function percentile(values, p) {
  if (!(p > 0 && p <= 100)) throw new RangeError('p must be in (0, 100].');
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, rank) - 1] ?? null;
}

/**
 * @typedef {object} ChaosRun
 * @property {string} id
 * @property {string} eventId
 * @property {string} status
 * @typedef {object} ChaosLedgerCount
 * @property {string} runId
 * @property {string} type     ledger entry type, e.g. run.started, step.completed
 * @property {string | null} nodeId  for step entries
 * @property {number} n
 * @typedef {object} ChaosStepRow
 * @property {string} runId
 * @property {string} nodeId
 * @property {string} status
 * @property {boolean} hasOutput
 * @typedef {object} ChaosInput
 * @property {readonly string[]} eventIds   events the script published (accepted)
 * @property {number} stepsPerRun
 * @property {readonly ChaosRun[]} runs     runs of the chaos flow
 * @property {readonly ChaosStepRow[]} steps
 * @property {readonly ChaosLedgerCount[]} ledger
 * @property {{ ok: boolean, count: number, failures: number } | null} verification
 */

/**
 * NFR-04 verdict: every published event started exactly one run, every run completed, every step
 * checkpointed once (one completed step row with an output, one step.completed entry), one
 * run.started and one run.completed per run, and the workspace ledger verifies.
 * @param {ChaosInput} input
 * @returns {{ ok: boolean, failures: string[], totals: Record<string, number> }}
 */
export function chaosVerdict(input) {
  const failures = [];
  const fail = (message) => {
    if (failures.length < 50) failures.push(message);
  };

  const runsByEvent = new Map();
  for (const run of input.runs) {
    runsByEvent.set(run.eventId, [...(runsByEvent.get(run.eventId) ?? []), run]);
  }
  for (const eventId of input.eventIds) {
    const runs = runsByEvent.get(eventId) ?? [];
    if (runs.length !== 1) fail(`event ${eventId} started ${runs.length} runs, expected 1`);
  }
  const published = new Set(input.eventIds);
  for (const eventId of runsByEvent.keys()) {
    if (!published.has(eventId)) fail(`run for event ${eventId} that the script did not publish`);
  }

  const completed = input.runs.filter((r) => r.status === 'completed');
  for (const run of input.runs) {
    if (run.status !== 'completed') fail(`run ${run.id} ended ${run.status}`);
  }

  const stepsByRun = new Map();
  for (const step of input.steps) {
    stepsByRun.set(step.runId, [...(stepsByRun.get(step.runId) ?? []), step]);
  }
  const entries = new Map();
  for (const row of input.ledger) {
    const key = `${row.runId}|${row.type}|${row.nodeId ?? ''}`;
    entries.set(key, (entries.get(key) ?? 0) + row.n);
  }
  let reExecuted = 0;
  for (const run of input.runs) {
    const steps = stepsByRun.get(run.id) ?? [];
    if (steps.length !== input.stepsPerRun) {
      fail(`run ${run.id} has ${steps.length} steps, expected ${input.stepsPerRun}`);
    }
    for (const step of steps) {
      if (step.status !== 'completed' || !step.hasOutput) {
        fail(`run ${run.id} step ${step.nodeId} is ${step.status} without its checkpoint`);
      }
      const n = entries.get(`${run.id}|step.completed|${step.nodeId}`) ?? 0;
      if (n !== 1) fail(`run ${run.id} step ${step.nodeId} has ${n} step.completed entries`);
    }
    for (const type of ['run.started', 'run.completed']) {
      const n = entries.get(`${run.id}|${type}|`) ?? 0;
      if (n !== 1) fail(`run ${run.id} has ${n} ${type} entries`);
    }
    reExecuted += input.ledger
      .filter((row) => row.runId === run.id && row.type === 'step.retry')
      .reduce((sum, row) => sum + row.n, 0);
  }

  if (!input.verification) fail('ledger verification did not run');
  else if (!input.verification.ok || input.verification.failures !== 0) {
    fail(
      `ledger verification failed: ${input.verification.failures} of ${input.verification.count}`,
    );
  }

  return {
    ok: failures.length === 0,
    failures,
    totals: {
      events: input.eventIds.length,
      runs: input.runs.length,
      completed: completed.length,
      steps: input.steps.length,
      stepRetries: reExecuted,
      ledgerEntriesVerified: input.verification?.count ?? 0,
    },
  };
}
