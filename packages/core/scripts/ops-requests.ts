// `pnpm --filter @weir/core ops:requests -- [--days 2]` (T7.9, D-159, D-168): lists the
// organisation export and plan change requests of the last N days (default 2) across every
// organisation. Needs DATABASE_URL (the repository root .env is loaded when present).
//
// Runbook (daily, and whenever the api logs "ops request: ..."):
//   1. Run this script. Each line is one request: when, organisation, kind, plan, ledger entry.
//   2. org_export: prepare the archive within 24 hours of the request (the console promises it)
//      and email the organisation's Owners (Settings > Members) a download link.
//   3. plan_change: sales contact the Owners; the plan itself is changed by sales.
//   A request already handled appears again until it is older than --days; keep the window short.

import { parseArgs } from 'node:util';
import { closeDatabase } from '@weir/db';
import { listOpsRequests } from '../src/settings/ops-requests';

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: { days: { type: 'string' } },
});
const days = Number(values.days ?? '2');

try {
  if (!Number.isInteger(days) || days < 1 || days > 90) {
    throw new Error('--days must be a whole number from 1 to 90.');
  }
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const requests = await listOpsRequests(since);
  if (requests.length === 0) process.stdout.write(`No requests in the last ${days} days.\n`);
  for (const r of requests) {
    process.stdout.write(
      `${r.requestedAt}  ${r.orgId}  ${r.orgSlug}  ${r.kind}${r.plan ? ` (${r.plan})` : ''}  ${r.entry}\n`,
    );
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Listing requests failed.'}\n`);
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
