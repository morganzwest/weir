// NFR-02 (SPEC §9): step scheduling overhead p95 < 250 ms between checkpoint and next step start.
// Each `load.chain.requested` starts the "Load: step chain" flow (record, code, condition,
// record), so every run has three checkpoint to next step gaps. k6 drives the arrival rate and
// checks acceptance; infra/load/run.mjs then reads the gaps from the steps table once the runs
// have finished (`started_at` of a step minus `ended_at` of the one before it) and computes p95.
//
//   RATE      runs started per second (default 20, so about 80 steps per second)
//   DURATION  default 2m
//   API_URL, API_KEY  from infra/load/run.mjs

import { check } from 'k6';
import { publish, summary, TREND_STATS } from './common.js';

const RATE = Number(__ENV.RATE || 20);
const DURATION = __ENV.DURATION || '2m';

export const options = {
  summaryTrendStats: TREND_STATS,
  scenarios: {
    chain: {
      executor: 'constant-arrival-rate',
      exec: 'chain',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 10,
      maxVUs: 100,
    },
  },
  thresholds: {
    checks: ['rate>0.999'],
    'dropped_iterations{scenario:chain}': ['count==0'],
  },
};

export function chain() {
  const res = publish('load.chain.requested');
  check(res, {
    'accepted (202)': (r) => r.status === 202,
    'started one run': (r) => r.status === 202 && (r.json('runs') ?? []).length === 1,
  });
}

export function handleSummary(data) {
  return summary('nfr-02-steps', data, ['http_req_duration', 'checks', 'http_reqs']);
}
