#!/usr/bin/env node
// Smoke emitter for the observability check (T8.1, D-176). Sends, over OTLP/HTTP JSON, the metrics
// the apps send (every `source: "app"` entry of ../metrics.json, with its labels) and a few spans
// shaped like the api's SERVER spans and the providers' CLIENT spans, so the collector's spanmetrics
// connector has something to count. Synthetic values only; no personal data.
//
//   node infra/observability/smoke/emit.mjs [endpoint] [ticks] [interval ms]
//   default endpoint http://127.0.0.1:14318 (the test collector in docker-compose.observability-test.yml)

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

const endpoint = (process.argv[2] ?? 'http://127.0.0.1:14318').replace(/\/$/, '');
const ticks = Number(process.argv[3] ?? 12);
const intervalMs = Number(process.argv[4] ?? 5000);

const catalogue = JSON.parse(readFileSync(new URL('../metrics.json', import.meta.url), 'utf8'));
const appMetrics = catalogue.metrics.filter((m) => m.source === 'app');

const BOUNDS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const BOUNDS_S = BOUNDS_MS.map((b) => b / 1000);
const nanos = (ms) => `${BigInt(Math.round(ms)) * 1_000_000n}`;
const kv = (attrs) =>
  Object.entries(attrs).map(([key, value]) => ({ key, value: { stringValue: String(value) } }));
const startMs = Date.now();

/** Every combination of the catalogue's sample label values (always small). */
function combinations(labels) {
  let rows = [{}];
  for (const [key, values] of Object.entries(labels)) {
    rows = rows.flatMap((row) => values.map((v) => ({ ...row, [key]: v })));
  }
  return rows;
}

/** Labels use Prometheus names in the catalogue; OTLP attributes use the dotted originals. */
const otelKey = (k) =>
  ({
    messaging_destination_name: 'messaging.destination.name',
    pgboss_job_state: 'pgboss.job.state',
  })[k] ?? k;
const otelAttrs = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [otelKey(k), v]));

function dataPoints(metric, tick, nowMs) {
  return combinations(metric.labels).map((row, i) => {
    const attributes = kv(otelAttrs(row));
    const common = { attributes, startTimeUnixNano: nanos(startMs), timeUnixNano: nanos(nowMs) };
    const failed = row.status === 'failed' || row.outcome === 'rate_limit';
    const per = failed ? 1 : 3 + i;
    if (metric.kind === 'counter') return { ...common, asDouble: per * (tick + 1) };
    if (metric.kind === 'gauge') return { ...common, asDouble: 5 + i + (tick % 3) };
    const bounds = metric.name === 'messaging_process_duration' ? BOUNDS_S : BOUNDS_MS;
    const count = per * (tick + 1);
    const bucketCounts = bounds.map(() => 0).concat([0]);
    bucketCounts[3] = Math.floor(count / 2);
    bucketCounts[5] = count - Math.floor(count / 2);
    return {
      ...common,
      count: String(count),
      sum: count * bounds[4],
      bucketCounts: bucketCounts.map(String),
      explicitBounds: bounds,
    };
  });
}

function metricsBody(tick, nowMs) {
  const byService = Map.groupBy(appMetrics, (m) => m.service);
  return {
    resourceMetrics: [...byService].map(([service, metrics]) => ({
      resource: { attributes: kv({ 'service.name': service }) },
      scopeMetrics: [
        {
          scope: { name: 'weir.smoke' },
          metrics: metrics.map((m) => {
            const points = dataPoints(m, tick, nowMs);
            if (m.kind === 'counter') {
              return {
                name: m.otel,
                sum: { dataPoints: points, aggregationTemporality: 2, isMonotonic: true },
              };
            }
            if (m.kind === 'gauge') return { name: m.otel, gauge: { dataPoints: points } };
            return { name: m.otel, histogram: { dataPoints: points, aggregationTemporality: 2 } };
          }),
        },
      ],
    })),
  };
}

const SERVER = 2;
const CLIENT = 3;
const span = (name, kind, attrs, error, nowMs, durationMs) => ({
  traceId: randomBytes(16).toString('hex'),
  spanId: randomBytes(8).toString('hex'),
  name,
  kind,
  startTimeUnixNano: nanos(nowMs - durationMs),
  endTimeUnixNano: nanos(nowMs),
  attributes: attrs.map(([key, value]) =>
    typeof value === 'number'
      ? { key, value: { intValue: String(value) } }
      : { key, value: { stringValue: value } },
  ),
  status: { code: error ? 2 : 1 },
});

function tracesBody(tick, nowMs) {
  const api = [];
  for (let i = 0; i < 10; i++) {
    const error = i === 0 && tick % 2 === 0;
    api.push(
      span(
        'POST /v1/events',
        SERVER,
        [
          ['http.request.method', 'POST'],
          ['http.route', '/v1/events'],
          ['http.response.status_code', error ? 500 : 202],
        ],
        error,
        nowMs,
        20 + i * 5,
      ),
    );
  }
  const engine = [
    span('provider.complete', CLIENT, [['weir.provider', 'anthropic']], false, nowMs, 900),
    span(
      'provider.complete',
      CLIENT,
      [
        ['weir.provider', 'openai'],
        ['error.type', 'rate_limit'],
      ],
      true,
      nowMs,
      120,
    ),
    span('engine.run.advance', 1, [], false, nowMs, 40),
  ];
  const resource = (service, spans) => ({
    resource: { attributes: kv({ 'service.name': service }) },
    scopeSpans: [{ scope: { name: 'weir.smoke' }, spans }],
  });
  return { resourceSpans: [resource('weir-api', api), resource('weir-engine', engine)] };
}

async function post(path, body) {
  const response = await fetch(`${endpoint}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${await response.text()}`);
}

for (let tick = 0; tick < ticks; tick++) {
  const nowMs = Date.now();
  await post('/v1/metrics', metricsBody(tick, nowMs));
  await post('/v1/traces', tracesBody(tick, nowMs));
  process.stdout.write(`smoke tick ${tick + 1}/${ticks}\n`);
  if (tick + 1 < ticks) await new Promise((resolve) => setTimeout(resolve, intervalMs));
}
