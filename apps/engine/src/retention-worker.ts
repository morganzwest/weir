// The privacy workers of the engine process (T6.3, SPEC FR-95, FR-96, §7.3, D-151 as amended by
// D-156):
// - `retention.sweep`: a pg-boss cron schedule at 02:30 UTC daily. The job only lists the
//   workspaces and sends one `retention.sweep_workspace` job each (singletonKey = workspace ID).
// - `retention.sweep_workspace`: sweeps one workspace through @weir/core's sweepWorkspace().
//   The queue is `stately`, so one workspace never has two sweeps active at once (a long first
//   sweep cannot overlap its own retry or the next night's job); a failed sweep fails only its
//   own job, and the watermarks make the retry start where it stopped.
// - `subject_keys.reindex`: re-indexes a workspace's subject keys after its PII fields changed.

import {
  type ReindexResult,
  reindexSubjectKeys,
  retentionSweepTargets,
  sweepWorkspace,
  type WorkspaceSweepResult,
} from '@weir/core';
import {
  QUEUE_NAMES,
  RETENTION_SWEEP_CRON,
  retentionSweepJobSchema,
  type WorkspaceJob,
  workspaceJobSchema,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface RetentionWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** Replace the @weir/core services in tests. */
  targets?: () => Promise<WorkspaceJob[]>;
  sweep?: (target: WorkspaceJob, now: Date) => Promise<WorkspaceSweepResult>;
  reindex?: (target: WorkspaceJob) => Promise<ReindexResult>;
}

export type RetentionBoss = Pick<PgBoss, 'work' | 'schedule' | 'send'>;

/**
 * The cron job: one `retention.sweep_workspace` job per workspace. A workspace whose previous
 * sweep is still queued is not queued twice (`stately`, singletonKey). Returns how many were sent.
 */
export async function fanOutRetentionSweep(
  boss: Pick<PgBoss, 'send'>,
  deps: RetentionWorkerDeps,
): Promise<number> {
  const targets = await (deps.targets ?? retentionSweepTargets)();
  let sent = 0;
  for (const target of targets) {
    const id = await boss.send(
      QUEUE_NAMES.retentionSweepWorkspace,
      { orgId: target.orgId, workspaceId: target.workspaceId },
      { singletonKey: target.workspaceId },
    );
    if (id) sent += 1;
  }
  deps.logger?.info(
    { queue: QUEUE_NAMES.retentionSweep, workspaces: targets.length, sent },
    'retention sweep queued',
  );
  return sent;
}

/** One workspace's sweep at the clock's now; throws so pg-boss retries the job. */
async function runWorkspaceSweep(
  target: WorkspaceJob,
  deps: RetentionWorkerDeps,
): Promise<WorkspaceSweepResult> {
  const sweep = deps.sweep ?? ((t: WorkspaceJob, now: Date) => sweepWorkspace(t as never, now));
  const result = await sweep(target, deps.clock.now());
  if (result.skipped || result.entrySeq !== null) {
    deps.logger?.info(
      { workspaceId: target.workspaceId, skipped: result.skipped, counts: result.counts },
      'retention sweep',
    );
  }
  return result;
}

/**
 * Schedules `retention.sweep` (cron, UTC) and starts the three workers. The queues are created
 * with the others from QUEUE_DEFINITIONS (registerRunWorkers), so this runs after it.
 */
export async function registerRetentionWorker(
  boss: RetentionBoss,
  deps: RetentionWorkerDeps,
): Promise<void> {
  await boss.schedule(QUEUE_NAMES.retentionSweep, RETENTION_SWEEP_CRON, {}, { tz: 'UTC' });
  const dropped = (queue: string, jobId: string) =>
    deps.logger?.warn({ queue, jobId }, 'dropped a job with an invalid payload');

  await boss.work(QUEUE_NAMES.retentionSweep, { localConcurrency: 1 }, async (jobs) => {
    for (const job of jobs) {
      if (!retentionSweepJobSchema.safeParse(job.data ?? {}).success) {
        dropped(QUEUE_NAMES.retentionSweep, job.id);
        continue;
      }
      await fanOutRetentionSweep(boss, deps);
    }
  });

  await boss.work(QUEUE_NAMES.retentionSweepWorkspace, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = workspaceJobSchema.safeParse(job.data);
      if (!parsed.success) {
        dropped(QUEUE_NAMES.retentionSweepWorkspace, job.id);
        continue;
      }
      try {
        await runWorkspaceSweep(parsed.data, deps);
      } catch (error) {
        deps.logger?.error(
          {
            queue: QUEUE_NAMES.retentionSweepWorkspace,
            workspaceId: parsed.data.workspaceId,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'retention sweep failed for a workspace; the job will be retried',
        );
        throw error;
      }
    }
  });

  await boss.work(QUEUE_NAMES.subjectKeysReindex, { localConcurrency: 1 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = workspaceJobSchema.safeParse(job.data);
      if (!parsed.success) {
        dropped(QUEUE_NAMES.subjectKeysReindex, job.id);
        continue;
      }
      const reindex = deps.reindex ?? ((t: WorkspaceJob) => reindexSubjectKeys(t as never));
      const counts = await reindex(parsed.data);
      deps.logger?.info(
        { queue: QUEUE_NAMES.subjectKeysReindex, workspaceId: parsed.data.workspaceId, ...counts },
        'subject keys re-indexed',
      );
    }
  });
}
