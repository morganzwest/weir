// The `agent.shadow_batch` worker (D-323): imports a shadow batch's tickets from HubSpot one at a
// time and queues a shadow run for each, through @weir/core. A failure a retry can fix throws, so
// pg-boss retries with the queue's backoff (progress is saved per ticket); on the last attempt
// what still fails is skipped. Logs carry IDs and counts only.

import {
  hubspotOAuthClientFromEnv,
  processShadowBatch,
  type ShadowBatchOutcome,
  secretsVaultFromEnv,
} from '@weir/core';
import { QUEUE_DEFINITIONS, QUEUE_NAMES } from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface ShadowBatchWorkerDeps {
  logger?: Logger;
  /** Replace the @weir/core service in tests. */
  process?: (data: unknown, lastAttempt: boolean) => Promise<ShadowBatchOutcome>;
}

const RETRY_LIMIT =
  QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.agentShadowBatch)?.retryLimit ?? 3;

/** Handles a batch of `agent.shadow_batch` jobs (exported for tests). */
export function shadowBatchHandler(deps: ShadowBatchWorkerDeps) {
  let vault: ReturnType<typeof secretsVaultFromEnv> | undefined;
  const run =
    deps.process ??
    ((data: unknown, lastAttempt: boolean) => {
      vault ??= secretsVaultFromEnv();
      return processShadowBatch(data, {
        vault,
        oauth: hubspotOAuthClientFromEnv(),
        lastAttempt,
        ...(deps.logger ? { logger: deps.logger } : {}),
      });
    });
  return async (jobs: { id: string; data: unknown; retryCount?: number }[]): Promise<void> => {
    for (const job of jobs) {
      const lastAttempt = (job.retryCount ?? 0) >= RETRY_LIMIT;
      const outcome = await run(job.data, lastAttempt);
      if (outcome.kind === 'invalid') {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.agentShadowBatch, jobId: job.id },
          'dropped a job with an invalid payload',
        );
      }
    }
  };
}

/** Starts the `agent.shadow_batch` worker (its queue is created with the others). */
export async function registerShadowBatchWorker(
  boss: Pick<PgBoss, 'work'>,
  deps: ShadowBatchWorkerDeps,
): Promise<void> {
  await boss.work(
    QUEUE_NAMES.agentShadowBatch,
    { localConcurrency: 1, pollingIntervalSeconds: 2 },
    shadowBatchHandler(deps),
  );
}
