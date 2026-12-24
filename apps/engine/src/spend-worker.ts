// The spend alert workers of the engine process (SPEC FR-47, FR-102, D-284):
// - `spend_alerts.check`: a pg-boss cron schedule every five minutes (UTC). The job only lists the
//   organisations with an active spend alert and sends one `spend_alerts.check_org` job each
//   (singletonKey = organisation ID).
// - `spend_alerts.check_org`: checks one organisation's rules through @weir/core's
//   checkOrgSpendAlerts(), which raises each reached rule at most once per day or month. The
//   queue is `stately`, so one organisation never has two checks active at once.

import { checkOrgSpendAlerts, spendAlertTargets } from '@weir/core';
import {
  QUEUE_NAMES,
  SPEND_ALERTS_CHECK_CRON,
  spendAlertsCheckJobSchema,
  spendAlertsCheckOrgJobSchema,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface SpendWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** Replace the @weir/core services in tests. */
  targets?: () => Promise<{ orgId: string }[]>;
  check?: (orgId: string, now: Date) => Promise<string[]>;
}

export type SpendBoss = Pick<PgBoss, 'work' | 'schedule' | 'send'>;

/** The cron job: one `spend_alerts.check_org` job per organisation. Returns how many were sent. */
async function fanOutSpendChecks(
  boss: Pick<PgBoss, 'send'>,
  deps: SpendWorkerDeps,
): Promise<number> {
  const targets = await (deps.targets ?? spendAlertTargets)();
  let sent = 0;
  for (const target of targets) {
    const id = await boss.send(
      QUEUE_NAMES.spendAlertsCheckOrg,
      { orgId: target.orgId },
      { singletonKey: target.orgId },
    );
    if (id) sent += 1;
  }
  if (targets.length > 0) {
    deps.logger?.debug(
      { queue: QUEUE_NAMES.spendAlertsCheck, organisations: targets.length, sent },
      'spend alert checks queued',
    );
  }
  return sent;
}

/** Schedules `spend_alerts.check` (cron, UTC) and starts both workers. */
export async function registerSpendWorker(boss: SpendBoss, deps: SpendWorkerDeps): Promise<void> {
  await boss.schedule(QUEUE_NAMES.spendAlertsCheck, SPEND_ALERTS_CHECK_CRON, {}, { tz: 'UTC' });
  const dropped = (queue: string, jobId: string) =>
    deps.logger?.warn({ queue, jobId }, 'dropped a job with an invalid payload');

  await boss.work(QUEUE_NAMES.spendAlertsCheck, { localConcurrency: 1 }, async (jobs) => {
    for (const job of jobs) {
      if (!spendAlertsCheckJobSchema.safeParse(job.data ?? {}).success) {
        dropped(QUEUE_NAMES.spendAlertsCheck, job.id);
        continue;
      }
      await fanOutSpendChecks(boss, deps);
    }
  });

  await boss.work(QUEUE_NAMES.spendAlertsCheckOrg, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = spendAlertsCheckOrgJobSchema.safeParse(job.data);
      if (!parsed.success) {
        dropped(QUEUE_NAMES.spendAlertsCheckOrg, job.id);
        continue;
      }
      const check = deps.check ?? checkOrgSpendAlerts;
      try {
        const fired = await check(parsed.data.orgId, deps.clock.now());
        if (fired.length > 0) {
          deps.logger?.info(
            { orgId: parsed.data.orgId, fired: fired.length },
            'spend alerts raised',
          );
        }
      } catch (error) {
        deps.logger?.error(
          {
            queue: QUEUE_NAMES.spendAlertsCheckOrg,
            orgId: parsed.data.orgId,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'spend alert check failed for an organisation; the job will be retried',
        );
        throw error;
      }
    }
  });
}
