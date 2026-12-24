// `pnpm --filter @weir/core invoice:record -- --org <org_…> --number INV-2026-011
//   --amount 1840.00 --period-start 2026-11-01 --period-end 2026-11-30 --issued 2026-12-02
//   [--status issued|paid|void]` (T7.9, D-42, D-159): records or updates a manual invoice that
// the Billing tab lists. Needs DATABASE_URL (the repository root .env is loaded when present).

import { parseArgs } from 'node:util';
import { closeDatabase } from '@weir/db';
import { isWeirError, ValidationFailed } from '@weir/schemas';
import { recordInvoice } from '../src/settings/invoices';

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    org: { type: 'string' },
    number: { type: 'string' },
    amount: { type: 'string' },
    'period-start': { type: 'string' },
    'period-end': { type: 'string' },
    issued: { type: 'string' },
    status: { type: 'string' },
  },
});

const pounds = /^\d+(\.\d{1,2})?$/.test(values.amount ?? '') ? Number(values.amount) : Number.NaN;

try {
  const { created } = await recordInvoice({
    orgId: values.org,
    number: values.number,
    amountPence: Math.round(pounds * 100),
    periodStart: values['period-start'],
    periodEnd: values['period-end'],
    issuedAt: values.issued,
    ...(values.status ? { status: values.status } : {}),
  });
  process.stdout.write(`Invoice ${values.number} ${created ? 'recorded' : 'updated'}.\n`);
} catch (error) {
  if (error instanceof ValidationFailed) {
    const issues = error.issues.map((issue) => `  ${issue.path}: ${issue.message}`);
    process.stderr.write([error.detail, ...issues, ''].join('\n'));
  } else if (isWeirError(error)) {
    process.stderr.write(`${error.message}\n`);
  } else {
    process.stderr.write('Recording the invoice failed.\n');
  }
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
