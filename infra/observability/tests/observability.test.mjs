// Static checks for the observability kit (T8.1, D-176): `node --test infra/observability/tests/observability.test.mjs`.
// - every series a dashboard or alert reads is in metrics.json, and every weir_* instrument the
//   code creates is in metrics.json (so a renamed metric cannot silently empty a panel);
// - dashboards are importable anywhere: unique uids, a Prometheus data source variable, the
//   environment filter on every query, generated files up to date;
// - every alert has a severity and a runbook section that exists;
// - the backup script pushes the metric the backup alerts read.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const root = here('../../../');
const read = (path) => readFileSync(`${root}${path}`, 'utf8');

const catalogue = JSON.parse(read('infra/observability/metrics.json')).metrics;
const known = new Set(
  catalogue.flatMap((m) =>
    m.kind === 'histogram' ? [`${m.name}_bucket`, `${m.name}_count`, `${m.name}_sum`] : [m.name],
  ),
);

/**
 * Metric names in a PromQL expression: identifiers directly followed by `{` or `[` (every selector
 * here has matchers or a range; annotation templates like `Queue {{` have a space and do not match).
 */
const seriesIn = (expr) => [...expr.matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)[{[]/g)].map((m) => m[1]);

const dashboardFiles = readdirSync(here('../dashboards')).filter((f) => f.endsWith('.json'));
const dashboards = dashboardFiles.map((f) => ({
  file: f,
  json: JSON.parse(readFileSync(here(`../dashboards/${f}`), 'utf8')),
}));
const targetsOf = (board) => board.panels.flatMap((p) => p.targets ?? []);

const rulesText = read('infra/observability/alerts/weir.rules.yml');
/** Each alert's name and the text of its rule (expression, labels, annotations). */
function alerts() {
  const out = [];
  const lines = rulesText.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const name = lines[i].match(/^\s+- alert: (\S+)/)?.[1];
    if (!name) continue;
    const block = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s+- (alert|name): /.test(lines[j])) break;
      block.push(lines[j]);
    }
    out.push({ name, text: block.join('\n') });
  }
  return out;
}

describe('metric catalogue', () => {
  it('lists every weir_* instrument the code creates', () => {
    const files = execFileSync('git', ['ls-files', 'apps/*/src/**.ts', 'packages/*/src/**.ts'], {
      cwd: root,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((f) => f && !f.endsWith('.test.ts'));
    const created = new Set();
    for (const file of files) {
      const text = read(file);
      for (const m of text.matchAll(
        /create(?:Counter|Histogram|UpDownCounter|ObservableGauge|Gauge)\(\s*'(weir_[a-z0-9_]+)'/g,
      )) {
        created.add(m[1]);
      }
      // retention.ts builds its counters through a small helper.
      for (const m of text.matchAll(/counter\(\s*'(weir_[a-z0-9_]+)'/g)) created.add(m[1]);
    }
    assert.ok(created.size >= 15, `found only ${created.size} instruments; is the scan broken?`);
    const names = new Set(catalogue.map((m) => m.otel));
    const missing = [...created].filter((n) => !names.has(n));
    assert.deepEqual(missing, [], 'add these to infra/observability/metrics.json');
  });

  it('points app metrics at files that exist and mention them', () => {
    for (const m of catalogue.filter((m) => m.source === 'app' && m.name.startsWith('weir_'))) {
      assert.ok(read(m.code).includes(`'${m.otel}'`), `${m.code} does not create ${m.otel}`);
    }
  });
});

describe('dashboards', () => {
  it('are the five the task asks for, generated and up to date', () => {
    assert.deepEqual(dashboardFiles.sort(), [
      'engine.json',
      'gateway.json',
      'postgres.json',
      'providers.json',
      'queues.json',
    ]);
    execFileSync(process.execPath, [here('../build-dashboards.mjs'), '--check'], { stdio: 'pipe' });
  });

  it('have unique uids and use only the data source variable', () => {
    const uids = dashboards.map((d) => d.json.uid);
    assert.equal(new Set(uids).size, uids.length);
    for (const { file, json } of dashboards) {
      assert.match(json.uid, /^weir-[a-z]+$/, file);
      assert.ok(
        json.templating.list.some((v) => v.name === 'datasource' && v.query === 'prometheus'),
        file,
      );
      for (const p of json.panels) {
        if (p.type === 'row') continue;
        assert.equal(p.datasource.uid, '$' + '{datasource}', `${file}: ${p.title}`);
        assert.ok(p.description !== undefined, `${file}: ${p.title} has no description`);
      }
    }
  });

  it('filter every query on the environment and read only catalogued series', () => {
    for (const { file, json } of dashboards) {
      for (const t of targetsOf(json)) {
        assert.match(t.expr, /deployment_environment=~"\$env"/, `${file}: ${t.expr}`);
        for (const s of seriesIn(t.expr)) {
          assert.ok(known.has(s), `${file}: ${s} is not in metrics.json`);
        }
      }
    }
  });

  it('have no em dashes in their copy', () => {
    for (const { file } of dashboards) {
      assert.ok(!readFileSync(here(`../dashboards/${file}`), 'utf8').includes('—'), file);
    }
  });
});

describe('alert rules', () => {
  const list = alerts();
  const runbook = read('docs/runbooks/observability.md');
  const anchors = new Set(
    [...runbook.matchAll(/^#{2,4} (.+)$/gm)].map((m) =>
      m[1]
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, '')
        .replace(/ /g, '-'),
    ),
  );

  it('cover queue depth, error rate, failed runs, disk 80% and backup age over 26 h', () => {
    const names = list.map((a) => a.name);
    for (const required of [
      'QueueBacklogHigh',
      'ApiErrorRateHigh',
      'FailedRunsSpike',
      'DiskUsageHigh',
      'BackupTooOld',
    ]) {
      assert.ok(names.includes(required), required);
    }
    assert.match(rulesText, /system_filesystem_utilization\{[^}]*\}\s*\)\s*> 0\.8/);
    assert.match(rulesText, /> 26 \* 3600/);
  });

  it('read only catalogued series', () => {
    for (const a of list) {
      for (const s of seriesIn(a.text)) {
        assert.ok(known.has(s), `${a.name}: ${s} is not in metrics.json`);
      }
    }
  });

  it('each have a severity and a runbook section that exists', () => {
    for (const a of list) {
      assert.match(a.text, /severity: (critical|warning)/, a.name);
      const anchor = a.text.match(/runbook_url: docs\/runbooks\/observability\.md#(\S+)/)?.[1];
      assert.ok(anchor, `${a.name} has no runbook_url`);
      assert.ok(anchors.has(anchor), `${a.name}: no "${anchor}" section in the runbook`);
    }
  });
});

describe('backup age signal', () => {
  it('backup.sh pushes the metric the backup alerts read, after the backup', () => {
    const script = read('infra/compose/walg/backup.sh');
    assert.ok(script.includes('weir_backup_last_success_timestamp_seconds'));
    assert.ok(script.indexOf('report_success\n') > script.indexOf('wal-g backup-push'));
    assert.ok(known.has('weir_backup_last_success_timestamp_seconds'));
  });
});
