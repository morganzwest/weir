// node --test infra/scripts/tests/audit-sarif.test.mjs
// The report of `pnpm audit --json` as SARIF for code scanning (.github/workflows/security-scan.yml).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditToSarif } from '../audit-sarif.mjs';

const SCRIPT = fileURLToPath(new URL('../audit-sarif.mjs', import.meta.url));

const advisory = (changes) => ({
  findings: [{ version: '1.0.0', paths: ['apps__api>example', 'packages__db>example'] }],
  title: 'example reads outside its folder',
  module_name: 'example',
  vulnerable_versions: '<1.0.1',
  patched_versions: '>=1.0.1',
  severity: 'high',
  cvss: { score: 7.5, vectorString: null },
  github_advisory_id: 'GHSA-aaaa-bbbb-cccc',
  url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
  ...changes,
});

const report = (...advisories) => ({
  advisories: Object.fromEntries(advisories.map((entry, index) => [index, entry])),
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
});

/** Runs the script on a file with this text, in a folder of its own. */
function run(text) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-sarif-'));
  try {
    const input = join(dir, 'audit.json');
    const output = join(dir, 'audit.sarif');
    writeFileSync(input, text);
    const result = spawnSync(process.execPath, [SCRIPT, input, output], { encoding: 'utf8' });
    const sarif = result.status === 0 ? JSON.parse(readFileSync(output, 'utf8')) : null;
    return { status: result.status, printed: result.stdout + result.stderr, sarif };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('each advisory is a rule and a result on the lockfile', () => {
  const [{ tool, results }] = auditToSarif(report(advisory())).runs;
  assert.equal(tool.driver.rules.length, 1);
  assert.equal(tool.driver.rules[0].id, 'GHSA-aaaa-bbbb-cccc');
  assert.equal(tool.driver.rules[0].properties['security-severity'], '7.5');
  assert.equal(results.length, 1);
  assert.equal(results[0].ruleId, 'GHSA-aaaa-bbbb-cccc');
  assert.equal(results[0].level, 'error');
  assert.match(
    results[0].message.text,
    /example 1\.0\.0: .*apps__api>example; packages__db>example/,
  );
  assert.equal(results[0].locations[0].physicalLocation.artifactLocation.uri, 'pnpm-lock.yaml');
});

test('without a usable score, the severity npm gives decides', () => {
  const severities = [
    advisory({ severity: 'critical', cvss: { score: 0, vectorString: null } }),
    advisory({ severity: 'high', cvss: { score: 5.3, vectorString: null } }),
    advisory({ severity: 'moderate', cvss: undefined }),
  ];
  const [{ tool }] = auditToSarif(report(...severities)).runs;
  const scores = tool.driver.rules.map((rule) => rule.properties['security-severity']);
  assert.deepEqual(scores, ['9.0', '7.0', '4.0']);
});

test('an advisory without a fix says so', () => {
  const [{ tool }] = auditToSarif(report(advisory({ patched_versions: null }))).runs;
  assert.match(tool.driver.rules[0].help.text, /Fixed in: no version yet/);
});

test('a clean audit is an empty result, which closes earlier alerts', () => {
  const { status, sarif } = run(JSON.stringify(report()));
  assert.equal(status, 0);
  assert.deepEqual(sarif.runs[0].results, []);
});

test('a failed audit is an error, not a clean result', () => {
  for (const text of ['', 'ERR_PNPM_AUDIT', '{"error":{"code":"ERR_PNPM_AUDIT"}}', 'null']) {
    assert.notEqual(run(text).status, 0, text);
  }
});

test('nothing about a finding is printed, whether it works or fails', () => {
  const good = run(JSON.stringify(report(advisory())));
  assert.equal(good.status, 0);
  assert.equal(good.printed, '');
  const broken = run(JSON.stringify(report(advisory({ severity: 'unheard-of' }))));
  assert.notEqual(broken.status, 0);
  assert.doesNotMatch(broken.printed, /example|GHSA|unheard-of/);
  const cut = run(JSON.stringify(report(advisory())).slice(0, -5));
  assert.notEqual(cut.status, 0);
  assert.doesNotMatch(cut.printed, /example|GHSA/);
});
