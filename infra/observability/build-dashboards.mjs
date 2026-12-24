#!/usr/bin/env node
// Builds the Grafana dashboards in ./dashboards from the definitions below (T8.1, D-176).
//   node infra/observability/build-dashboards.mjs          write the JSON files
//   node infra/observability/build-dashboards.mjs --check  fail if a committed file is out of date
// The JSON files are what operators import (Grafana Cloud, self-hosted Grafana); this script only
// keeps the five consistent. Every series is in ../metrics.json (tests/observability.test.mjs).
// Each dashboard asks for a Prometheus data source and filters on deployment_environment ($env).

import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

/** Grafana's data source variable, which the importer binds to a Prometheus data source. */
const DS = { type: 'prometheus', uid: '$' + '{datasource}' };
const E = 'deployment_environment=~"$env"';
const RI = '$__rate_interval';

/** Selector with the environment filter and optional extra matchers. */
const sel = (metric, extra = '') => `${metric}{${E}${extra ? `, ${extra}` : ''}}`;
const rate = (metric, extra) => `rate(${sel(metric, extra)}[${RI}])`;
const quantile = (q, metric, by = '', extra = '') =>
  `histogram_quantile(${q}, sum by (le${by ? `, ${by}` : ''}) (${rate(`${metric}_bucket`, extra)}))`;

const API = 'service_name="weir-api", span_kind="SPAN_KIND_SERVER"';
const API_ERRORS = `${API}, status_code="STATUS_CODE_ERROR"`;

function datasourceVar() {
  return {
    name: 'datasource',
    label: 'Data source',
    type: 'datasource',
    query: 'prometheus',
    current: {},
    hide: 0,
    refresh: 1,
  };
}

function queryVar(name, label, query, { all = true } = {}) {
  return {
    name,
    label,
    type: 'query',
    datasource: DS,
    query: { query, refId: `${name}-var` },
    definition: query,
    refresh: 2,
    includeAll: all,
    multi: all,
    allValue: '.*',
    current: all ? { text: 'All', value: '$__all' } : {},
    sort: 1,
    hide: 0,
  };
}

const target = (expr, legend, refId) => ({
  datasource: DS,
  expr,
  legendFormat: legend ?? '__auto',
  range: true,
  refId,
});

const REF = 'ABCDEFGH';

/** A panel; layout is filled in by `layout`. */
function panel(
  type,
  title,
  description,
  queries,
  { unit = 'short', w = 12, h = 8, thresholds, decimals, max } = {},
) {
  const steps = [{ color: 'green', value: null }];
  for (const [value, color] of thresholds ?? []) steps.push({ color, value });
  return {
    type,
    title,
    description,
    _w: w,
    _h: h,
    datasource: DS,
    targets: queries.map(([expr, legend], i) => target(expr, legend, REF[i])),
    fieldConfig: {
      defaults: {
        unit,
        ...(decimals === undefined ? {} : { decimals }),
        ...(max === undefined ? {} : { max, min: 0 }),
        thresholds: { mode: 'absolute', steps },
        color: { mode: type === 'stat' ? 'thresholds' : 'palette-classic' },
        ...(type === 'timeseries'
          ? {
              custom: {
                drawStyle: 'line',
                lineWidth: 1,
                fillOpacity: 10,
                showPoints: 'never',
                spanNulls: false,
                thresholdsStyle: { mode: thresholds ? 'line' : 'off' },
              },
            }
          : {}),
      },
      overrides: [],
    },
    options:
      type === 'stat'
        ? {
            reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false },
            colorMode: 'value',
            graphMode: 'area',
            justifyMode: 'auto',
            textMode: 'auto',
          }
        : {
            legend: { displayMode: 'list', placement: 'bottom', showLegend: true },
            tooltip: { mode: 'multi', sort: 'desc' },
          },
  };
}

const ts = (title, description, queries, opts) =>
  panel('timeseries', title, description, queries, opts);
const stat = (title, description, queries, opts) =>
  panel('stat', title, description, queries, { w: 6, h: 4, ...opts });
const row = (title) => ({ type: 'row', title, collapsed: false, panels: [], _w: 24, _h: 1 });

/** Assigns ids and grid positions, left to right, top to bottom. */
function layout(panels) {
  let x = 0;
  let y = 0;
  let rowH = 0;
  return panels.map((p, i) => {
    const { _w: w, _h: h, ...rest } = p;
    if (x + w > 24) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    const placed = { id: i + 1, gridPos: { x, y, w, h }, ...rest };
    x += w;
    rowH = Math.max(rowH, h);
    if (x >= 24) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    return placed;
  });
}

function dashboard(uid, title, description, panels, extraVars = []) {
  return {
    uid,
    title,
    description,
    tags: ['weir'],
    editable: true,
    graphTooltip: 1,
    schemaVersion: 39,
    version: 1,
    refresh: '1m',
    time: { from: 'now-6h', to: 'now' },
    timezone: 'utc',
    links: [
      {
        type: 'dashboards',
        tags: ['weir'],
        asDropdown: true,
        title: 'Weir',
        includeVars: true,
        keepTime: true,
      },
    ],
    annotations: { list: [] },
    templating: {
      list: [
        datasourceVar(),
        queryVar('env', 'Environment', 'label_values(deployment_environment)'),
        ...extraVars,
      ],
    },
    panels: layout(panels),
  };
}

const gateway = dashboard(
  'weir-gateway',
  'Weir: gateway and API',
  'Events through gateway.publish() (FR-22), routing, signed webhooks and the public API.',
  [
    stat(
      'Events per second',
      'Events published, accepted and blocked.',
      [[`sum(${rate('weir_events_total')})`, 'events/s']],
      { unit: 'reqps', decimals: 2 },
    ),
    stat(
      'Blocked share',
      'Events the gateway checks blocked (schema, permission, budget, rate, chain).',
      [
        [
          `sum(${rate('weir_events_total', 'status="blocked"')}) / sum(${rate('weir_events_total')})`,
          'blocked',
        ],
      ],
      {
        unit: 'percentunit',
        thresholds: [
          [0.05, 'orange'],
          [0.2, 'red'],
        ],
      },
    ),
    stat(
      'Gateway p95',
      'NFR-01 target: p95 under 150 ms.',
      [[quantile(0.95, 'weir_gateway_duration_ms'), 'p95']],
      { unit: 'ms', thresholds: [[150, 'red']] },
    ),
    stat(
      'API server errors',
      'Share of API requests answered with 5xx. Alert ApiErrorRateHigh at 5%.',
      [
        [
          `sum(${rate('weir_span_calls_total', API_ERRORS)}) / sum(${rate('weir_span_calls_total', API)})`,
          '5xx',
        ],
      ],
      {
        unit: 'percentunit',
        thresholds: [
          [0.01, 'orange'],
          [0.05, 'red'],
        ],
      },
    ),
    row('Gateway'),
    ts(
      'Events by status',
      'Published events per second.',
      [[`sum by (status) (${rate('weir_events_total')})`, '{{status}}']],
      { unit: 'reqps' },
    ),
    ts(
      'Gateway duration',
      'Time inside gateway.publish(), all checks included.',
      [
        [quantile(0.5, 'weir_gateway_duration_ms'), 'p50'],
        [quantile(0.95, 'weir_gateway_duration_ms'), 'p95'],
        [quantile(0.99, 'weir_gateway_duration_ms'), 'p99'],
      ],
      { unit: 'ms', thresholds: [[150, 'red']] },
    ),
    ts(
      'Routing',
      'What accepted events started: runs, agent turns and resumed waits.',
      [
        [`sum(${rate('weir_runs_queued_total')})`, 'runs queued'],
        [`sum(${rate('weir_agent_turns_queued_total')})`, 'agent turns queued'],
        [`sum(${rate('weir_waits_resumed_total')})`, 'waits resumed'],
      ],
      { unit: 'ops' },
    ),
    ts(
      'Flows skipped',
      'Flows that matched an event but did not run, by reason.',
      [[`sum by (reason) (${rate('weir_route_skipped_total')})`, '{{reason}}']],
      { unit: 'ops' },
    ),
    row('API'),
    ts(
      'API requests by route',
      'Requests per second by route pattern (never the raw URL).',
      [[`sum by (http_route) (${rate('weir_span_calls_total', API)})`, '{{http_route}}']],
      { unit: 'reqps' },
    ),
    ts(
      'API server errors by route',
      'Share of requests answered with 5xx.',
      [
        [
          `sum by (http_route) (${rate('weir_span_calls_total', API_ERRORS)}) / sum by (http_route) (${rate('weir_span_calls_total', API)})`,
          '{{http_route}}',
        ],
      ],
      { unit: 'percentunit', thresholds: [[0.05, 'red']] },
    ),
    ts(
      'API p95 by route',
      'Server time per request, 95th percentile.',
      [[quantile(0.95, 'weir_span_duration', 'http_route', API), '{{http_route}}']],
      { unit: 'ms' },
    ),
    ts(
      'Webhook deliveries refused',
      'Signed deliveries refused before the gateway (D-124), by reason.',
      [[`sum by (reason) (${rate('weir_hook_rejected_total')})`, '{{reason}}']],
      { unit: 'ops' },
    ),
  ],
);

const engine = dashboard(
  'weir-engine',
  'Weir: engine and runs',
  'Run admission, completion and failures, step duration and retries, and errors by service.',
  [
    stat(
      'Runs started per minute',
      '',
      [[`sum(${rate('weir_runs_started_total')}) * 60`, 'started']],
      { unit: 'short', decimals: 1 },
    ),
    stat(
      'Runs finished per minute',
      '',
      [[`sum(${rate('weir_runs_finished_total')}) * 60`, 'finished']],
      { unit: 'short', decimals: 1 },
    ),
    stat(
      'Failed share, 15 min',
      'Alert FailedRunsSpike when over 10% and three times the day’s share.',
      [
        [
          `sum(rate(${sel('weir_runs_finished_total', 'status="failed"')}[15m])) / sum(rate(${sel('weir_runs_finished_total')}[15m]))`,
          'failed',
        ],
      ],
      {
        unit: 'percentunit',
        thresholds: [
          [0.05, 'orange'],
          [0.1, 'red'],
        ],
      },
    ),
    stat(
      'Step retries per minute',
      '',
      [[`sum(${rate('weir_step_retries_total')}) * 60`, 'retries']],
      { unit: 'short', decimals: 1, thresholds: [[10, 'orange']] },
    ),
    row('Runs'),
    ts(
      'Runs finished by status',
      'Runs per minute by final status.',
      [
        [`sum by (status) (${rate('weir_runs_finished_total')}) * 60`, '{{status}}'],
        [`sum(${rate('weir_runs_started_total')}) * 60`, 'started'],
      ],
      { unit: 'short' },
    ),
    ts(
      'Failed runs',
      'Failed runs per 15 minutes.',
      [
        [
          `sum(increase(${sel('weir_runs_finished_total', 'status="failed"')}[15m]))`,
          'failed in 15 min',
        ],
      ],
      { unit: 'short', thresholds: [[5, 'orange']] },
    ),
    row('Steps'),
    ts(
      'Step duration p95 by type',
      'Handler time per step type. NFR-02 covers scheduling overhead.',
      [[quantile(0.95, 'weir_step_duration_ms', 'type'), '{{type}}']],
      { unit: 'ms' },
    ),
    ts(
      'Step retries by type',
      'Retries per minute by step type.',
      [[`sum by (type) (${rate('weir_step_retries_total')}) * 60`, '{{type}}']],
      { unit: 'short' },
    ),
    row('Services'),
    ts(
      'Span error share by service',
      'Share of spans that ended in error, per service.',
      [
        [
          `sum by (service_name) (${rate('weir_span_calls_total', 'status_code="STATUS_CODE_ERROR"')}) / sum by (service_name) (${rate('weir_span_calls_total')})`,
          '{{service_name}}',
        ],
      ],
      { unit: 'percentunit' },
    ),
    ts(
      'Slowest spans p95',
      'Ten slowest span names by 95th percentile.',
      [
        [
          `topk(10, ${quantile(0.95, 'weir_span_duration', 'service_name, span_name')})`,
          '{{service_name}} {{span_name}}',
        ],
      ],
      { unit: 'ms' },
    ),
    ts(
      'Retention sweep rows',
      'Rows the nightly retention sweep changed, by table (D-151).',
      [
        [
          `sum by (kind, table) (increase(${sel('weir_retention_rows_total')}[1h]))`,
          '{{kind}} {{table}}',
        ],
      ],
      { unit: 'short' },
    ),
    ts(
      'Workspaces skipped by retention',
      'Workspaces the sweep skipped, by reason (legal hold).',
      [
        [
          `sum by (reason) (increase(${sel('weir_retention_workspaces_skipped_total')}[1h]))`,
          '{{reason}}',
        ],
      ],
      { unit: 'short' },
    ),
  ],
);

const Q = 'messaging_destination_name=~"$queue"';
const queues = dashboard(
  'weir-queues',
  'Weir: queues',
  'pg-boss queues (run.start, run.advance, agent.turn, knowledge.ingest and the cron jobs) from pg-boss’s own OpenTelemetry metrics.',
  [
    stat(
      'Ready jobs',
      'Jobs ready to run now and not picked up. Alert QueueBacklogHigh at 500 for 10 min.',
      [[`sum(${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="ready"`)})`, 'ready']],
      {
        unit: 'short',
        thresholds: [
          [100, 'orange'],
          [500, 'red'],
        ],
      },
    ),
    stat(
      'Active jobs',
      '',
      [[`sum(${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="active"`)})`, 'active']],
      { unit: 'short' },
    ),
    stat(
      'Deferred jobs',
      'Retries and delays waiting for their start time.',
      [[`sum(${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="deferred"`)})`, 'deferred']],
      { unit: 'short' },
    ),
    stat(
      'Failed jobs retained',
      'Failed jobs still kept by pg-boss (a rolling count).',
      [[`sum(${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="failed"`)})`, 'failed']],
      { unit: 'short', thresholds: [[1, 'orange']] },
    ),
    ts(
      'Ready jobs by queue',
      'Backlog per queue. The line is the alert threshold.',
      [
        [
          `max by (messaging_destination_name) (${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="ready"`)})`,
          '{{messaging_destination_name}}',
        ],
      ],
      { unit: 'short', thresholds: [[500, 'red']] },
    ),
    ts(
      'Active jobs by queue',
      '',
      [
        [
          `max by (messaging_destination_name) (${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="active"`)})`,
          '{{messaging_destination_name}}',
        ],
      ],
      { unit: 'short' },
    ),
    ts(
      'Deferred jobs by queue',
      '',
      [
        [
          `max by (messaging_destination_name) (${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="deferred"`)})`,
          '{{messaging_destination_name}}',
        ],
      ],
      { unit: 'short' },
    ),
    ts(
      'Failed jobs by queue',
      '',
      [
        [
          `max by (messaging_destination_name) (${sel('pgboss_queue_jobs', `${Q}, pgboss_job_state="failed"`)})`,
          '{{messaging_destination_name}}',
        ],
      ],
      { unit: 'short' },
    ),
    ts(
      'Jobs processed by queue',
      'Jobs finished per second.',
      [
        [
          `sum by (messaging_destination_name) (${rate('messaging_process_duration_count', Q)})`,
          '{{messaging_destination_name}}',
        ],
      ],
      { unit: 'ops' },
    ),
    ts(
      'Processing time p95 by queue',
      'Time a worker spends on a job.',
      [
        [
          quantile(0.95, 'messaging_process_duration', 'messaging_destination_name', Q),
          '{{messaging_destination_name}}',
        ],
      ],
      { unit: 's' },
    ),
  ],
  [queryVar('queue', 'Queue', 'label_values(pgboss_queue_jobs, messaging_destination_name)')],
);

const P = 'provider=~"$provider"';
const providers = dashboard(
  'weir-providers',
  'Weir: model providers',
  'Model calls by provider and model: volume, failures, latency, tokens and list-price cost (D-118).',
  [
    stat(
      'Calls per minute',
      '',
      [[`sum(${rate('weir_provider_duration_ms_count', P)}) * 60`, 'calls']],
      { unit: 'short', decimals: 1 },
    ),
    stat(
      'Failed share',
      'Alert ProviderErrorRateHigh at 20% for 10 min.',
      [
        [
          `sum(${rate('weir_provider_duration_ms_count', `${P}, outcome!="ok"`)}) / sum(${rate('weir_provider_duration_ms_count', P)})`,
          'failed',
        ],
      ],
      {
        unit: 'percentunit',
        thresholds: [
          [0.05, 'orange'],
          [0.2, 'red'],
        ],
      },
    ),
    stat('Tokens per minute', '', [[`sum(${rate('weir_agent_tokens_total', P)}) * 60`, 'tokens']], {
      unit: 'short',
    }),
    stat(
      'Cost in range',
      'List-price cost over the selected time range.',
      [[`sum(increase(${sel('weir_agent_cost_pence_total', P)}[$__range])) / 100`, 'cost']],
      { unit: 'currencyGBP', decimals: 2 },
    ),
    ts(
      'Calls by provider and outcome',
      'Calls per second; outcome is ok or the error kind.',
      [
        [
          `sum by (provider, outcome) (${rate('weir_provider_duration_ms_count', P)})`,
          '{{provider}} {{outcome}}',
        ],
      ],
      { unit: 'ops' },
    ),
    ts(
      'Failed share by provider',
      '',
      [
        [
          `sum by (provider) (${rate('weir_provider_duration_ms_count', `${P}, outcome!="ok"`)}) / sum by (provider) (${rate('weir_provider_duration_ms_count', P)})`,
          '{{provider}}',
        ],
      ],
      { unit: 'percentunit', thresholds: [[0.2, 'red']] },
    ),
    ts(
      'Latency p95 by model',
      'Whole call, including retries inside the adapter.',
      [
        [
          quantile(0.95, 'weir_provider_duration_ms', 'provider, model', P),
          '{{provider}} {{model}}',
        ],
      ],
      { unit: 'ms' },
    ),
    ts(
      'Latency p50 by model',
      '',
      [
        [
          quantile(0.5, 'weir_provider_duration_ms', 'provider, model', P),
          '{{provider}} {{model}}',
        ],
      ],
      { unit: 'ms' },
    ),
    ts(
      'Tokens per minute by model',
      '',
      [
        [
          `sum by (provider, model, direction) (${rate('weir_agent_tokens_total', P)}) * 60`,
          '{{provider}} {{model}} {{direction}}',
        ],
      ],
      { unit: 'short' },
    ),
    ts(
      'Cost per hour by model',
      'List-price cost in pounds per hour.',
      [
        [
          `sum by (provider, model) (increase(${sel('weir_agent_cost_pence_total', P)}[1h])) / 100`,
          '{{provider}} {{model}}',
        ],
      ],
      { unit: 'currencyGBP' },
    ),
  ],
  [queryVar('provider', 'Provider', 'label_values(weir_provider_duration_ms_count, provider)')],
);

const postgres = dashboard(
  'weir-postgres',
  'Weir: Postgres, host and backups',
  'Postgres statistics (weir_monitor), host disk, CPU and memory, and WAL-G base backup age.',
  [
    stat('Database size', '', [[`sum(${sel('postgresql_db_size')})`, 'size']], { unit: 'bytes' }),
    stat(
      'Connections used',
      'Backends as a share of max_connections.',
      [[`sum(${sel('postgresql_backends')}) / max(${sel('postgresql_connection_max')})`, 'used']],
      {
        unit: 'percentunit',
        thresholds: [
          [0.6, 'orange'],
          [0.8, 'red'],
        ],
      },
    ),
    stat(
      'Data volume used',
      'Alert DiskUsageHigh at 80%.',
      [[`max(${sel('system_filesystem_utilization', 'mountpoint="/hostfs/pgdata"')})`, 'pgdata']],
      {
        unit: 'percentunit',
        thresholds: [
          [0.7, 'orange'],
          [0.8, 'red'],
        ],
      },
    ),
    stat(
      'Last base backup',
      'Age of the last successful WAL-G base backup. Alert BackupTooOld at 26 h.',
      [
        [
          `time() - max(max_over_time(${sel('weir_backup_last_success_timestamp_seconds')}[30h]))`,
          'age',
        ],
      ],
      { unit: 's', thresholds: [[93600, 'red']] },
    ),
    row('Postgres'),
    ts(
      'Connections',
      '',
      [
        [`sum(${sel('postgresql_backends')})`, 'backends'],
        [`max(${sel('postgresql_connection_max')})`, 'max_connections'],
      ],
      { unit: 'short' },
    ),
    ts(
      'Transactions',
      'Commits and rollbacks per second.',
      [
        [`sum(${rate('postgresql_commits_total')})`, 'commits'],
        [`sum(${rate('postgresql_rollbacks_total')})`, 'rollbacks'],
      ],
      { unit: 'ops' },
    ),
    ts(
      'Deadlocks and temp files',
      'Per 5 minutes. Temp files mean work_mem is too small for a query.',
      [
        [`sum(increase(${sel('postgresql_deadlocks_total')}[5m]))`, 'deadlocks'],
        [`sum(increase(${sel('postgresql_temp_files_total')}[5m]))`, 'temp files'],
      ],
      { unit: 'short' },
    ),
    ts(
      'Database size',
      '',
      [
        [
          `sum by (postgresql_database_name) (${sel('postgresql_db_size')})`,
          '{{postgresql_database_name}}',
        ],
      ],
      { unit: 'bytes' },
    ),
    ts(
      'Largest tables',
      'Ten largest tables.',
      [
        [
          `topk(10, max by (postgresql_table_name) (${sel('postgresql_table_size')}))`,
          '{{postgresql_table_name}}',
        ],
      ],
      { unit: 'bytes' },
    ),
    ts(
      'Live rows in largest tables',
      '',
      [
        [
          `topk(10, max by (postgresql_table_name) (${sel('postgresql_rows', 'state="live"')}))`,
          '{{postgresql_table_name}}',
        ],
      ],
      { unit: 'short' },
    ),
    row('Host'),
    ts(
      'Disk used',
      'Root volume (/) and Postgres data volume. The line is the 80% alert.',
      [
        [
          `max by (mountpoint) (${sel('system_filesystem_utilization', 'mountpoint=~"/|/hostfs/pgdata"')})`,
          '{{mountpoint}}',
        ],
      ],
      { unit: 'percentunit', max: 1, thresholds: [[0.8, 'red']] },
    ),
    ts(
      'CPU and memory',
      '',
      [
        [`1 - avg(${sel('system_cpu_utilization', 'state="idle"')})`, 'CPU busy'],
        [`sum(${sel('system_memory_utilization', 'state="used"')})`, 'memory used'],
      ],
      { unit: 'percentunit', max: 1 },
    ),
    ts(
      'Load average',
      '5-minute load average (the reference host has 4 vCPUs).',
      [[`max(${sel('system_cpu_load_average_5m')})`, 'load 5m']],
      { unit: 'short' },
    ),
    ts(
      'Base backup age',
      'Hours since the last successful base backup.',
      [
        [
          `(time() - max(max_over_time(${sel('weir_backup_last_success_timestamp_seconds')}[30h]))) / 3600`,
          'hours',
        ],
      ],
      { unit: 'h', thresholds: [[26, 'red']] },
    ),
  ],
);

export const DASHBOARDS = { gateway, engine, queues, providers, postgres };

const dir = new URL('./dashboards/', import.meta.url);
const check = process.argv.includes('--check');
let stale = 0;
for (const [name, board] of Object.entries(DASHBOARDS)) {
  const file = new URL(`${name}.json`, dir);
  const json = `${JSON.stringify(board, null, 2)}\n`;
  if (check) {
    // Compared as data: Biome may lay the committed JSON out differently.
    let current;
    try {
      current = JSON.parse(readFileSync(file, 'utf8'));
    } catch {}
    if (!isDeepStrictEqual(current, board)) {
      stale++;
      process.stderr.write(
        `dashboards/${name}.json is out of date: run node infra/observability/build-dashboards.mjs\n`,
      );
    }
  } else {
    writeFileSync(file, json);
  }
}
if (stale > 0) process.exit(1);
