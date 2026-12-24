// NFR-01 (SPEC §9): the gateway accepts an event in p95 < 150 ms at 50 events/s sustained,
// excluding agent and flow work. `load.gateway.ping` has no subscribing flow, so each request is
// POST /v1/events end to end: API key, the ordered gateway checks (schema, permission, budget,
// agent chain, rate limit, idempotency), the events row and its ledger entry, the routing lookup.
//
//   RATE      events per second (default 50)
//   DURATION  measured phase (default 5m), after a 30 s warm-up at the same rate that is not
//             counted
//   API_URL, API_KEY  from infra/load/run.mjs

import { check } from 'k6';
import { publish, summary, TREND_STATS } from './common.js';

const RATE = Number(__ENV.RATE || 50);
const DURATION = __ENV.DURATION || '5m';
const WARMUP = '30s';

export const options = {
  discardResponseBodies: false,
  summaryTrendStats: TREND_STATS,
  scenarios: {
    warmup: {
      executor: 'constant-arrival-rate',
      exec: 'gateway',
      rate: RATE,
      timeUnit: '1s',
      duration: WARMUP,
      preAllocatedVUs: 20,
      maxVUs: 200,
      tags: { phase: 'warmup' },
    },
    measured: {
      executor: 'constant-arrival-rate',
      exec: 'gateway',
      startTime: WARMUP,
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 200,
      tags: { phase: 'measured' },
    },
  },
  thresholds: {
    'http_req_duration{phase:measured}': ['p(95)<150'],
    'checks{phase:measured}': ['rate>0.999'],
    // The arrival rate must actually be sustained: no iterations dropped for lack of VUs.
    'dropped_iterations{scenario:measured}': ['count==0'],
  },
};

export function gateway() {
  const res = publish('load.gateway.ping');
  check(res, { 'accepted (202)': (r) => r.status === 202 });
}

export function handleSummary(data) {
  return summary('nfr-01-gateway', data, [
    'http_req_duration{phase:measured}',
    'checks{phase:measured}',
    'http_reqs',
    'dropped_iterations',
  ]);
}
