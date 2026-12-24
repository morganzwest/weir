// The plug-in knowledge sync workers of the engine process (D-250):
// - `knowledge.sync`: a pg-boss cron schedule every 5 minutes. It lists the SharePoint sources whose
//   next sync is due (knowledge_sync_targets(), IDs only) and queues one `knowledge.sync_source`
//   each (singletonKey = source ID). The queue is `stately`, so a source keeps at most one queued
//   and one active sync whoever asked for it (the cron, "Sync now" or the chain below).
// - `knowledge.sync_source`: syncs one source through @weir/core, a few delta pages per job. When
//   the round goes on it queues the next job at once; when Microsoft asks Weir to wait (429 or 503
//   with Retry-After) it queues the next job after that many seconds. A finished, failed or skipped
//   round ends the chain: the cron starts the next one when it is due. An unexpected failure (the
//   database, the vault) is thrown, so pg-boss retries it once; the sync state is saved after every
//   page, so the retry goes on where it stopped.

import {
  type KnowledgeSyncTargetRef,
  knowledgeSyncTargets,
  type SharepointSyncOutcome,
  secretsVaultFromEnv,
  syncSharepointSource,
} from '@weir/core';
import { KNOWLEDGE_SYNC_CRON, knowledgeSyncSourceJobSchema, QUEUE_NAMES } from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import type { PgBoss } from 'pg-boss';

export interface KnowledgeSyncWorkerDeps {
  clock: { now(): Date };
  logger?: Logger;
  /** Replace the @weir/core services in tests. */
  targets?: () => Promise<KnowledgeSyncTargetRef[]>;
  sync?: (target: KnowledgeSyncTargetRef, signal?: AbortSignal) => Promise<SharepointSyncOutcome>;
}

export type KnowledgeSyncBoss = Pick<PgBoss, 'work' | 'schedule' | 'send'>;

/** The cron job: one sync per due source. Returns how many were queued. */
async function fanOutKnowledgeSyncs(
  boss: Pick<PgBoss, 'send'>,
  deps: KnowledgeSyncWorkerDeps,
): Promise<number> {
  const targets = await (deps.targets ?? knowledgeSyncTargets)();
  let sent = 0;
  for (const target of targets) {
    const id = await boss.send(
      QUEUE_NAMES.knowledgeSyncSource,
      { ...target },
      { singletonKey: target.sourceId },
    );
    if (id) sent += 1;
  }
  if (sent > 0) {
    deps.logger?.info(
      { queue: QUEUE_NAMES.knowledgeSync, sources: targets.length, sent },
      'knowledge syncs queued',
    );
  }
  return sent;
}

/** Schedules `knowledge.sync` and starts both workers. Queues come from QUEUE_DEFINITIONS. */
export async function registerKnowledgeSyncWorker(
  boss: KnowledgeSyncBoss,
  deps: KnowledgeSyncWorkerDeps,
): Promise<void> {
  // One vault for every sync, made on first use (tests replace the service).
  let vault: ReturnType<typeof secretsVaultFromEnv> | undefined;
  const sync =
    deps.sync ??
    ((target: KnowledgeSyncTargetRef, signal?: AbortSignal) => {
      vault ??= secretsVaultFromEnv();
      return syncSharepointSource(target, {
        vault,
        clock: deps.clock,
        ...(signal ? { signal } : {}),
        ...(deps.logger ? { logger: deps.logger } : {}),
      });
    });

  await boss.schedule(QUEUE_NAMES.knowledgeSync, KNOWLEDGE_SYNC_CRON, {}, { tz: 'UTC' });

  await boss.work(QUEUE_NAMES.knowledgeSync, { localConcurrency: 1 }, async (jobs) => {
    for (const _job of jobs) await fanOutKnowledgeSyncs(boss, deps);
  });

  await boss.work(QUEUE_NAMES.knowledgeSyncSource, { localConcurrency: 2 }, async (jobs) => {
    for (const job of jobs) {
      const parsed = knowledgeSyncSourceJobSchema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.knowledgeSyncSource, jobId: job.id },
          'dropped a job with an invalid payload',
        );
        continue;
      }
      const target = parsed.data as KnowledgeSyncTargetRef;
      const outcome = await sync(target, job.signal);
      deps.logger?.debug(
        {
          queue: QUEUE_NAMES.knowledgeSyncSource,
          sourceId: target.sourceId,
          outcome: outcome.status,
          ...(outcome.status === 'failed' ? { code: outcome.error } : {}),
        },
        'knowledge sync job done',
      );
      if (outcome.status === 'more') {
        await boss.send(
          QUEUE_NAMES.knowledgeSyncSource,
          { ...target },
          { singletonKey: target.sourceId },
        );
      } else if (outcome.status === 'throttled') {
        await boss.send(
          QUEUE_NAMES.knowledgeSyncSource,
          { ...target },
          { singletonKey: target.sourceId, startAfter: outcome.retryAfterSeconds },
        );
      }
    }
  });
}
