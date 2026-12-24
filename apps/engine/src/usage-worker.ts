// The usage workers of the engine process (T7.9, SPEC FR-120, §10 `usage_counters`, D-159):
// - `usage.rollup`: a pg-boss cron schedule at 03:15 UTC daily. The job only lists the
//   organisations and sends one `usage.rollup_org` job each (singletonKey = organisation ID).
// - `usage.rollup_org`: recounts one organisation's current and previous month through
//   @weir/core's rollupOrgUsage(), then rewrites its recent daily spend (rollupOrgSpend, D-283).
//   The queue is `stately`, so one organisation never has two counts active at once; a failed
//   count fails only its own job and is retried (both steps are idempotent).

import {
  rollupOrgSpend,
  rollupOrgUsage,
  type SpendRollup,
  type UsageCounts,
  usageRollupTargets,
} from '@weir/core';
import {
  QUEUE_NAMES,
  USAGE_ROLLUP_CRON,
  usageRollupJobSchema,
  usageRollupOrgJobSchema,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface UsageWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** Replace the @weir/core services in tests. */
  targets?: () => Promise<{ orgId: string }[]>;
  rollup?: (orgId: string, now: Date) => Promise<UsageCounts[]>;
  spendRollup?: (orgId: string, now: Date) => Promise<SpendRollup | null>;
}

export type UsageBoss = Pick<PgBoss, 'work' | 'schedule' | 'send'>;

/** The cron job: one `usage.rollup_org` job per organisation. Returns how many were sent. */
async function fanOutUsageRollup(
  boss: Pick<PgBoss, 'send'>,
  deps: UsageWorkerDeps,
): Promise<number> {
  const targets = await (deps.targets ?? usageRollupTargets)();
  let sent = 0;
  for (const target of targets) {
    const id = await boss.send(
      QUEUE_NAMES.usageRollupOrg,
      { orgId: target.orgId },
      { singletonKey: target.orgId },
    );
    if (id) sent += 1;
  }
  deps.logger?.info(
    { queue: QUEUE_NAMES.usageRollup, organisations: targets.length, sent },
    'usage roll-up queued',
  );
  return sent;
}

/** Schedules `usage.rollup` (cron, UTC) and starts both workers. Queues come from QUEUE_DEFINITIONS. */
export async function registerUsageWorker(boss: UsageBoss, deps: UsageWorkerDeps): Promise<void> {
  await boss.schedule(QUEUE_NAMES.usageRollup, USAGE_ROLLUP_CRON, {}, { tz: 'UTC' });
  const dropped = (queue: string, jobId: string) =>
    deps.logger?.warn({ queue, jobId }, 'dropped a job with an invalid payload');

  await boss.work(QUEUE_NAMES.usageRollup, { localConcurrency: 1 }, async (jobs) => {
    for (const job of jobs) {
      if (!usageRollupJobSchema.safeParse(job.data ?? {}).success) {
        dropped(QUEUE_NAMES.usageRollup, job.id);
        continue;
      }
      await fanOutUsageRollup(boss, deps);
    }
  });

  await boss.work(QUEUE_NAMES.usageRollupOrg, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = usageRollupOrgJobSchema.safeParse(job.data);
      if (!parsed.success) {
        dropped(QUEUE_NAMES.usageRollupOrg, job.id);
        continue;
      }
      const rollup = deps.rollup ?? rollupOrgUsage;
      const spendRollup = deps.spendRollup ?? rollupOrgSpend;
      try {
        const now = deps.clock.now();
        const counts = await rollup(parsed.data.orgId, now);
        const spend = await spendRollup(parsed.data.orgId, now);
        deps.logger?.info(
          {
            orgId: parsed.data.orgId,
            periods: counts.map((c) => c.period),
            spendDays: spend ? `${spend.from}..${spend.to}` : null,
            spendRows: spend?.rows ?? 0,
          },
          'usage counted',
        );
      } catch (error) {
        deps.logger?.error(
          {
            queue: QUEUE_NAMES.usageRollupOrg,
            orgId: parsed.data.orgId,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'usage roll-up failed for an organisation; the job will be retried',
        );
        throw error;
      }
    }
  });
}
