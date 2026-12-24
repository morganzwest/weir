// The `agent.shadow_run` worker (D-320). A malformed payload is logged and dropped; a failure a
// retry can fix throws so pg-boss retries with the queue's backoff (replies already saved are
// kept, so a retry writes only the rest). When the last attempt fails, the run is settled as
// failed. Uses the same dependencies as the `agent.turn` worker.

import {
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
  type ShadowRunJob,
  shadowRunJobSchema,
} from '@weir/schemas';
import type { WorkerBoss } from '../workers';
import { failShadowRun, runShadowRun, type ShadowRunDeps } from './shadow-run';

export interface ShadowWorkerOptions {
  /** Runs one process works at once (each waits on models). Default 2. */
  concurrency?: number;
}

const RETRY_LIMIT =
  QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.agentShadowRun)?.retryLimit ?? 2;

/** Handles a batch of `agent.shadow_run` jobs (exported for tests). */
export function shadowRunHandler(deps: ShadowRunDeps) {
  return async (
    jobs: { id: string; data: unknown; retryCount?: number; signal?: AbortSignal }[],
  ): Promise<void> => {
    for (const job of jobs) {
      const parsed = shadowRunJobSchema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.agentShadowRun, jobId: job.id },
          'dropped a job with an invalid payload',
        );
        continue;
      }
      const data: ShadowRunJob = parsed.data;
      const lastAttempt = (job.retryCount ?? 0) >= RETRY_LIMIT;
      try {
        const outcome = await runShadowRun(data, deps, {
          lastAttempt,
          signal: job.signal ?? new AbortController().signal,
        });
        deps.logger?.debug(
          {
            queue: QUEUE_NAMES.agentShadowRun,
            shadowRunId: data.shadowRunId,
            outcome: outcome.kind,
          },
          'shadow run job done',
        );
      } catch (error) {
        if (!lastAttempt) throw error;
        deps.logger?.error(
          {
            queue: QUEUE_NAMES.agentShadowRun,
            shadowRunId: data.shadowRunId,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'shadow run failed on its last attempt',
        );
        await failShadowRun(data, deps);
      }
    }
  };
}

/** Starts the `agent.shadow_run` worker on a started `boss` (its queue is created with the others). */
export async function registerShadowWorker(
  boss: WorkerBoss,
  deps: ShadowRunDeps,
  options: ShadowWorkerOptions = {},
): Promise<void> {
  await boss.work(
    QUEUE_NAMES.agentShadowRun,
    { localConcurrency: options.concurrency ?? 2, pollingIntervalSeconds: 2 },
    shadowRunHandler(deps),
  );
}
