// Shared parts of the k6 scripts (infra/load/README.md). k6 runs these in its own JavaScript
// runtime (grafana/k6 image), not in Node.

import http from 'k6/http';

export const API_URL = __ENV.API_URL || 'http://api:3001';
const API_KEY = __ENV.API_KEY;
if (!API_KEY) throw new Error('API_KEY is required (written by load:setup).');

const HEADERS = {
  authorization: `Bearer ${API_KEY}`,
  'content-type': 'application/json',
};

/** POST /v1/events with a unique reference per iteration; no personal data in the body. */
export function publish(name, tags) {
  const n = Math.floor(Math.random() * 1_000_000);
  const body = JSON.stringify({ name, data: { ref: `LD-${__VU}-${__ITER}`, n } });
  return http.post(`${API_URL}/v1/events`, body, { headers: HEADERS, tags });
}

export const TREND_STATS = ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'];

/** Writes the full summary to /out/<name>.json and prints one line per headline metric. */
export function summary(name, data, metrics) {
  const lines = [`${name}:`];
  for (const metric of metrics) {
    const values = data.metrics[metric]?.values;
    if (!values) continue;
    const shown = Object.entries(values)
      .map(([k, v]) => `${k}=${typeof v === 'number' ? Math.round(v * 100) / 100 : v}`)
      .join(' ');
    lines.push(`  ${metric}: ${shown}`);
  }
  const failed = Object.entries(data.metrics).flatMap(([metric, m]) =>
    Object.entries(m.thresholds ?? {})
      .filter(([, t]) => !t.ok)
      .map(([expr]) => `${metric} ${expr}`),
  );
  lines.push(
    failed.length === 0 ? '  thresholds: all passed' : `  thresholds FAILED: ${failed.join(', ')}`,
  );
  return {
    stdout: `${lines.join('\n')}\n`,
    [`/out/${name}.json`]: JSON.stringify(data, null, 2),
  };
}
