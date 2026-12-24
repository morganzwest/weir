// The prototype's usage figures for the reference tenant (gov-pages §4.5, D-200): this month's
// counters, so Settings > Usage and spend is not empty in a demo. They are written only when the
// month has no row yet; the nightly `usage.rollup` recounts them from the source tables afterwards.
// Safe to run again.

import { type OrgId, organisations, schema, type TenantCtx, withTenant } from '@weir/db';
import { eq } from 'drizzle-orm';
import { currentUsagePeriod } from '../settings/usage';

/** gov-pages §4.5 meters; ledger storage "3.2 GB". */
const SAMPLE_USAGE = {
  events: 48_210,
  runs: 12_904,
  steps: 96_330,
  tokens: 18_640_000,
  ledgerBytes: Math.round(3.2 * 1024 ** 3),
} as const;

export async function seedSampleUsage(tenant: TenantCtx, orgId: OrgId, now: Date): Promise<void> {
  await withTenant(tenant, async (tx) => {
    const [org] = await tx
      .select({ timeZone: organisations.timeZone })
      .from(organisations)
      .where(eq(organisations.id, orgId));
    const period = currentUsagePeriod(now, org?.timeZone ?? 'Europe/London');
    await tx
      .insert(schema.usageCounters)
      .values({ orgId, period, ...SAMPLE_USAGE, computedAt: now.toISOString() })
      .onConflictDoNothing();
  });
}
