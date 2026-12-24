// The prototype's billing figures for the reference tenant (gov-pages §4.5, D-200): this month's
// usage counters and the three paid invoices, so Settings > Billing and usage is not empty in a
// demo. Invoices go through `recordInvoice`, the `invoice:record` path finance uses. The counters
// are written only when the month has no row yet; the nightly `usage.rollup` recounts them from
// the source tables afterwards. Safe to run again.

import { type OrgId, organisations, schema, type TenantCtx, withTenant } from '@weir/db';
import { eq } from 'drizzle-orm';
import { recordInvoice } from '../settings/invoices';
import { currentUsagePeriod } from '../settings/usage';

/** gov-pages §4.5 meters; ledger storage "3.2 GB". */
const SAMPLE_USAGE = {
  events: 48_210,
  runs: 12_904,
  steps: 96_330,
  tokens: 18_640_000,
  ledgerBytes: Math.round(3.2 * 1024 ** 3),
} as const;

/** gov-pages §4.5 seed invoices: number, month invoiced, amount, all paid. */
const SAMPLE_INVOICES = [
  { number: 'INV-2026-011', month: '2026-11', amountPence: 184_000 },
  { number: 'INV-2026-010', month: '2026-10', amountPence: 162_240 },
  { number: 'INV-2026-009', month: '2026-09', amountPence: 150_510 },
] as const;

function monthBounds(month: string): { start: string; end: string; issued: string } {
  const [year = 0, mon = 1] = month.split('-').map(Number);
  const start = new Date(Date.UTC(year, mon - 1, 1));
  const next = new Date(Date.UTC(year, mon, 1));
  return {
    start: start.toISOString(),
    end: new Date(next.getTime() - 1000).toISOString(),
    // Finance issues each invoice on the 2nd of the next month.
    issued: new Date(next.getTime() + 86_400_000).toISOString(),
  };
}

export async function seedSampleBilling(
  tenant: TenantCtx,
  orgId: OrgId,
  now: Date,
): Promise<{ usage: boolean; invoices: number }> {
  const usage = await withTenant(tenant, async (tx) => {
    const [org] = await tx
      .select({ timeZone: organisations.timeZone })
      .from(organisations)
      .where(eq(organisations.id, orgId));
    const period = currentUsagePeriod(now, org?.timeZone ?? 'Europe/London');
    const rows = await tx
      .insert(schema.usageCounters)
      .values({ orgId, period, ...SAMPLE_USAGE, computedAt: now.toISOString() })
      .onConflictDoNothing()
      .returning({ period: schema.usageCounters.period });
    return rows.length > 0;
  });
  let invoices = 0;
  for (const invoice of SAMPLE_INVOICES) {
    const bounds = monthBounds(invoice.month);
    const { created } = await recordInvoice({
      orgId,
      number: invoice.number,
      amountPence: invoice.amountPence,
      periodStart: bounds.start,
      periodEnd: bounds.end,
      issuedAt: bounds.issued,
      status: 'paid',
    });
    if (created) invoices += 1;
  }
  return { usage, invoices };
}
