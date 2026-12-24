// pg-boss workers for the run queues (SPEC §7.3, D-103, D-104, D-132): `run.start`, `run.advance`,
// `run.timeout`, `approval.sla` and `wait.timeout`. Payloads are validated; a malformed job is logged and dropped
// (retrying cannot fix it). Anything a handler throws is an infrastructure error, so pg-boss retries the job with
// the queue's backoff; step failures never throw (they are run outcomes).

import { type ApprovalId, ensureQueues, type RunId, type StepId } from '@weir/db';
import {
  approvalSlaJobSchema,
  QUEUE_NAMES,
  runAdvanceJobSchema,
  runStartJobSchema,
  runTimeoutJobSchema,
  waitTimeoutJobSchema,
} from '@weir/schemas';
import type { PgBoss } from 'pg-boss';
import { startQueuedRuns } from './admission';
import { advance, waitTimeoutDue } from './advance';
import { approvalSlaDue } from './approvals';
import { timeoutRun } from './timeout';
import type { EngineDeps } from './types';

/** The part of PgBoss the workers use (tests pass a fake). */
export type WorkerBoss = Pick<PgBoss, 'work' | 'createQueue'>;

export interface RunWorkerOptions {
  /** `run.advance` jobs one process works at once (each executes one step). Default 8. */
  advanceConcurrency?: number;
  /** `run.start` and `run.timeout` jobs one process works at once. Default 2. */
  controlConcurrency?: number;
}

// NOTIFY wakes workers only for jobs that are ready now. Jobs sent with startAfter (retry backoff,
// delay steps, lease and locked-run re-checks, run deadlines) are found by polling, which pg-boss
// relaxes to 30 s while NOTIFY is active. That would stretch a 1 s backoff (FR-72) to up to 30 s,
// so the run queues keep polling at their base rate: one cheap indexed query per queue and
// process every second (advance) or two (start, timeout).
const ADVANCE_POLLING = { pollingIntervalSeconds: 1, notifyPollingIntervalSeconds: 1 } as const;
const CONTROL_POLLING = { pollingIntervalSeconds: 2, notifyPollingIntervalSeconds: 2 } as const;

interface ZodLike<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
}

function handle<T extends { runId: string }>(
  schema: ZodLike<T>,
  name: string,
  deps: EngineDeps,
  fn: (runId: RunId, data: T) => Promise<unknown>,
) {
  return async (jobs: { id: string; data: unknown }[]) => {
    for (const job of jobs) {
      const parsed = schema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn({ queue: name, jobId: job.id }, 'dropped a job with an invalid payload');
        continue;
      }
      const result = await fn(parsed.data.runId as RunId, parsed.data);
      deps.logger?.debug({ queue: name, runId: parsed.data.runId, result }, 'run job done');
    }
  };
}

/**
 * Creates the engine queues (pg-boss `createQueue` is idempotent) and starts the run workers on
 * `boss`, which must already be started. Stopping `boss` gracefully lets active jobs finish.
 */
export async function registerRunWorkers(
  boss: WorkerBoss,
  deps: EngineDeps,
  options: RunWorkerOptions = {},
): Promise<void> {
  await ensureQueues(boss);
  const control = { localConcurrency: options.controlConcurrency ?? 2, ...CONTROL_POLLING };
  await boss.work(
    QUEUE_NAMES.runStart,
    control,
    handle(runStartJobSchema, QUEUE_NAMES.runStart, deps, (runId) => startQueuedRuns(runId, deps)),
  );
  await boss.work(
    QUEUE_NAMES.runAdvance,
    { localConcurrency: options.advanceConcurrency ?? 8, ...ADVANCE_POLLING },
    handle(runAdvanceJobSchema, QUEUE_NAMES.runAdvance, deps, (runId) => advance(runId, deps)),
  );
  await boss.work(
    QUEUE_NAMES.runTimeout,
    control,
    handle(runTimeoutJobSchema, QUEUE_NAMES.runTimeout, deps, (runId) => timeoutRun(runId, deps)),
  );
  // FR-83, D-132: an approval's SLA. A short transaction per job, like the run timeout.
  await boss.work(QUEUE_NAMES.approvalSla, control, async (jobs) => {
    for (const job of jobs) {
      const parsed = approvalSlaJobSchema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.approvalSla, jobId: job.id },
          'dropped a job with an invalid payload',
        );
        continue;
      }
      const approvalId = parsed.data.approvalId as ApprovalId;
      const result = await approvalSlaDue(approvalId, deps);
      deps.logger?.debug(
        { queue: QUEUE_NAMES.approvalSla, approvalId, result },
        'approval job done',
      );
    }
  });
  // FR-73, D-134: a wait step's timeout. A short transaction per job, like the run timeout.
  await boss.work(
    QUEUE_NAMES.waitTimeout,
    control,
    handle(waitTimeoutJobSchema, QUEUE_NAMES.waitTimeout, deps, (runId, data) =>
      waitTimeoutDue(runId, data.stepId as StepId, deps),
    ),
  );
}
