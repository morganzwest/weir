// node infra/scripts/audit-sarif.mjs <audit.json> <out.sarif>
//
// Turns the report of `pnpm audit --json` into SARIF, the format GitHub code scanning reads, so that
// only people with write access see the findings (.github/workflows/security-scan.yml). That workflow
// has public logs: this script never prints a finding.

import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Code scanning takes its severity from this number. The levels are those of CVSS, used when an
// advisory has no score of its own or one that belongs to a lower level than npm gives it.
const LOWEST_SCORE = { critical: 9, high: 7, moderate: 4, low: 0.1, info: 0.1 };

/** One rule and one result for each advisory. Throws when `report` is not an audit report. */
export function auditToSarif(report) {
  if (!report?.advisories || !report.metadata?.vulnerabilities) {
    throw new Error('Not a pnpm audit report: the audit itself failed');
  }
  const advisories = Object.values(report.advisories);
  const rules = advisories.map((advisory) => {
    const lowest = LOWEST_SCORE[advisory.severity];
    if (lowest === undefined) throw new Error('The audit report has an unknown severity');
    return {
      id: advisory.github_advisory_id,
      shortDescription: { text: `${advisory.module_name}: ${advisory.title}` },
      helpUri: advisory.url,
      help: {
        text: `Affected versions: ${advisory.vulnerable_versions}. Fixed in: ${advisory.patched_versions ?? 'no version yet'}. ${advisory.url}`,
      },
      properties: {
        tags: ['security'],
        'security-severity': Math.max(advisory.cvss?.score ?? 0, lowest).toFixed(1),
      },
    };
  });
  const results = advisories.map((advisory) => {
    const versions = advisory.findings.map((finding) => finding.version).join(', ');
    // A package deep in the tree can have thousands of paths.
    const paths = advisory.findings.flatMap((finding) => finding.paths).slice(0, 5);
    return {
      ruleId: advisory.github_advisory_id,
      level: isHigh(advisory.severity) ? 'error' : 'warning',
      message: {
        text: `${advisory.module_name} ${versions}: ${advisory.title}. Used by, for example: ${paths.join('; ')}`,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: 'pnpm-lock.yaml' },
            region: { startLine: 1 },
          },
        },
      ],
    };
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{ tool: { driver: { name: 'pnpm audit', rules } }, results }],
  };
}

function isHigh(severity) {
  return severity === 'critical' || severity === 'high';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) throw new Error('Usage: audit-sarif.mjs <audit.json> <out.sarif>');
  let report;
  try {
    report = JSON.parse(readFileSync(input, 'utf8'));
  } catch {
    // The parser's own message quotes the file.
    throw new Error('Not a pnpm audit report: the file is not JSON');
  }
  writeFileSync(output, JSON.stringify(auditToSarif(report)));
}
