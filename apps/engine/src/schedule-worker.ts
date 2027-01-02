// The schedule worker of the engine process (SPEC §7.3 `schedule.tick`, FR-20, ADR 0010): a pg-boss
// cron schedule every minute (UTC). Each job publishes the schedule triggers that are due through
// @weir/core's publishDueSchedules(), which claims every time once, so jobs may overlap.

import { publishDueSchedules, type ScheduleTickResult } from '@weir/core';
import { QUEUE_NAMES, SCHEDULE_TICK_CRON, scheduleTickJobSchema } from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface ScheduleWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** Replaces the @weir/core service in tests. */
  tick?: () => Promise<ScheduleTickResult>;
}

export type ScheduleBoss = Pick<PgBoss, 'work' | 'schedule'>;

/** Schedules `schedule.tick` (cron, UTC) and starts its worker. */
export async function registerScheduleWorker(
  boss: ScheduleBoss,
  deps: ScheduleWorkerDeps,
): Promise<void> {
  const queue = QUEUE_NAMES.scheduleTick;
  const { clock, logger } = deps;
  await boss.schedule(queue, SCHEDULE_TICK_CRON, {}, { tz: 'UTC' });
  await boss.work(queue, { localConcurrency: 1 }, async (jobs) => {
    for (const job of jobs) {
      if (!scheduleTickJobSchema.safeParse(job.data ?? {}).success) {
        logger?.warn({ queue, jobId: job.id }, 'dropped a job with an invalid payload');
        continue;
      }
      try {
        const result = await (deps.tick ?? (() => publishDueSchedules({ clock, logger })))();
        if (result.published + result.blocked > 0) {
          logger?.info({ queue, ...result }, 'scheduled flows published');
        }
      } catch (error) {
        logger?.error(
          { queue, err: error instanceof Error ? { name: error.name } : {} },
          'the schedules could not be read; the next tick tries again',
        );
        throw error;
      }
    }
  });
}
