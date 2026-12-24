// Sample spend for the reference tenant (D-283, D-284): 90 days of daily spend per sample agent
// in the roll-up table, older than the live window, so the Spend charts are not empty in a demo;
// the last few days come from the seeded turns and steps as in production. Also one spend alert,
// added through the service (ledger `spend_alert.created`). The figures are made up but stable:
// a weekday pattern from the agent's position and the day, no randomness. Safe to run again:
// history is written only when the organisation has none, the alert only when it has no rule.

import {
  agents,
  type OrgId,
  spendAlertRules,
  spendDaily,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  addDays,
  dayInTimeZone,
  daysInRange,
  SPEND_BACKFILL_DAYS,
  SPEND_LIVE_DAYS,
} from '@weir/schemas';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { orgTimeZone } from '../settings/spend';
import { createSpendAlert } from '../settings/spend-alerts';

/** Micro-pence per model call by model family (roughly the list prices, D-118). */
function callCost(model: string): number {
  if (/opus/.test(model)) return 6_000_000;
  if (/haiku|mini|flash|small/.test(model)) return 300_000;
  return 1_500_000;
}

/** A stable number in [0, 1) from two integers. */
function wave(a: number, b: number): number {
  const x = Math.sin(a * 12.9898 + b * 78.233) * 43_758.5453;
  return x - Math.floor(x);
}

export async function seedSampleSpend(
  tenant: TenantCtx,
  orgId: OrgId,
  owner: { userId: UserId; name: string; workspaceId: WorkspaceId },
  now: Date,
): Promise<{ days: number; alert: boolean }> {
  const days = await withTenant(tenant, async (tx) => {
    const [existing] = await tx
      .select({ day: spendDaily.day })
      .from(spendDaily)
      .where(eq(spendDaily.orgId, orgId))
      .limit(1);
    if (existing) return 0;
    const timeZone = await orgTimeZone(tx, orgId);
    const today = dayInTimeZone(now, timeZone);
    const rowsOf = await tx
      .select({
        id: agents.id,
        workspaceId: agents.workspaceId,
        provider: agents.provider,
        model: agents.model,
      })
      .from(agents)
      .where(and(eq(agents.orgId, orgId), eq(agents.kind, 'llm'), isNull(agents.deletedAt)))
      .orderBy(asc(agents.createdAt), asc(agents.id));
    // D-256: only model agents spend; their provider and model are always set.
    const sample = rowsOf.flatMap((agent) =>
      agent.provider && agent.model
        ? [{ ...agent, provider: agent.provider, model: agent.model }]
        : [],
    );
    const history = daysInRange(
      addDays(today, -(SPEND_BACKFILL_DAYS - 1)),
      addDays(today, -SPEND_LIVE_DAYS),
    );
    const computedAt = now.toISOString();
    const rows: (typeof spendDaily.$inferInsert)[] = [];
    history.forEach((day, d) => {
      const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
      const quiet = weekday === 0 || weekday === 6 ? 0.45 : 1;
      sample.forEach((agent, a) => {
        const unit = callCost(agent.model);
        const turns = Math.round((8 + 30 * wave(a + 1, d)) * quiet);
        const steps = a % 2 === 0 ? Math.round((2 + 10 * wave(d, a + 7)) * quiet) : 0;
        for (const [source, calls] of [
          ['turn', turns],
          ['step', steps],
        ] as const) {
          if (calls === 0) continue;
          rows.push({
            orgId,
            workspaceId: agent.workspaceId,
            day,
            agentId: agent.id,
            source,
            provider: agent.provider,
            model: agent.model.slice(0, 200),
            calls,
            tokensIn: calls * (1100 + Math.round(400 * wave(d + 3, a))),
            tokensOut: calls * (180 + Math.round(120 * wave(a + 5, d))),
            costMicroPence: Math.round(calls * unit * (0.8 + 0.4 * wave(d, a))),
            computedAt,
          });
        }
      });
    });
    for (let i = 0; i < rows.length; i += 500) {
      await tx.insert(spendDaily).values(rows.slice(i, i + 500));
    }
    return rows.length > 0 ? history.length : 0;
  });

  const [rule] = await withTenant(tenant, (tx) =>
    tx
      .select({ id: spendAlertRules.id })
      .from(spendAlertRules)
      .where(eq(spendAlertRules.orgId, orgId))
      .limit(1),
  );
  if (rule) return { days, alert: false };
  await createSpendAlert(
    {
      tenant,
      workspace: { id: owner.workspaceId },
      role: 'owner',
      user: { id: owner.userId, name: owner.name },
    },
    { workspaceId: owner.workspaceId, kind: 'daily', thresholdPence: 2_500 },
    { clock: { now: () => now } },
  );
  return { days, alert: true };
}
