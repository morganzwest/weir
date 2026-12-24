// The `agent.test_run` worker (D-290). A malformed payload is logged and dropped; a failure a retry
// can fix throws so pg-boss retries with the queue's backoff (results already saved are kept, so a
// retry runs only the tests left). When the last attempt fails, the run is settled as failed so it
// stops blocking new runs. Uses the same dependencies as the `agent.turn` worker.

import {
  type AgentTestRunJob,
  agentTestRunJobSchema,
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
} from '@weir/schemas';
import type { WorkerBoss } from '../workers';
import { type AgentTestRunDeps, failAgentTestRun, runAgentTestRun } from './test-run';

export interface AgentTestWorkerOptions {
  /** Runs one process works at once (each waits on models). Default 2. */
  concurrency?: number;
}

const RETRY_LIMIT =
  QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.agentTestRun)?.retryLimit ?? 2;

/** Handles a batch of `agent.test_run` jobs (exported for tests). */
export function agentTestRunHandler(deps: AgentTestRunDeps) {
  return async (
    jobs: { id: string; data: unknown; retryCount?: number; signal?: AbortSignal }[],
  ): Promise<void> => {
    for (const job of jobs) {
      const parsed = agentTestRunJobSchema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.agentTestRun, jobId: job.id },
          'dropped a job with an invalid payload',
        );
        continue;
      }
      const data: AgentTestRunJob = parsed.data;
      const lastAttempt = (job.retryCount ?? 0) >= RETRY_LIMIT;
      try {
        const outcome = await runAgentTestRun(data, deps, {
          lastAttempt,
          signal: job.signal ?? new AbortController().signal,
        });
        deps.logger?.debug(
          { queue: QUEUE_NAMES.agentTestRun, testRunId: data.testRunId, outcome: outcome.kind },
          'agent test run job done',
        );
      } catch (error) {
        if (!lastAttempt) throw error;
        deps.logger?.error(
          {
            queue: QUEUE_NAMES.agentTestRun,
            testRunId: data.testRunId,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'agent test run failed on its last attempt',
        );
        await failAgentTestRun(data, deps);
      }
    }
  };
}

/** Starts the `agent.test_run` worker on a started `boss` (its queue is created with the others). */
export async function registerAgentTestWorker(
  boss: WorkerBoss,
  deps: AgentTestRunDeps,
  options: AgentTestWorkerOptions = {},
): Promise<void> {
  await boss.work(
    QUEUE_NAMES.agentTestRun,
    { localConcurrency: options.concurrency ?? 2, pollingIntervalSeconds: 2 },
    agentTestRunHandler(deps),
  );
}
