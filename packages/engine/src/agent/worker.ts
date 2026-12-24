// The `agent.turn` worker (SPEC §7.3 `agent.turn` retry 3, FR-43, FR-48, D-123). A malformed payload
// is logged and dropped; a failure retrying can fix (provider outage, vault unreachable, database)
// throws so pg-boss retries with the queue's backoff, and the last attempt decides with the
// organisation's fallback model or fails the turn with the failed reply.

import { listPricedModels } from '@weir/db';
import { cachedPriceBook, modelAdapterFactoryFromEnv, modelProviderMode } from '@weir/providers';
import { agentTurnJobSchema, QUEUE_DEFINITIONS, QUEUE_NAMES } from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import { engineVaultFromEnv } from '../connection-store';
import { jevDepsFromEnv } from '../jev';
import { knowledgeRetrieverFromEnv } from '../knowledge-retrieval';
import { storedProviderKeys } from '../provider-keys';
import type { Clock } from '../types';
import type { WorkerBoss } from '../workers';
import { type AgentTurnDeps, runAgentTurn } from './turn';

export interface AgentTurnWorkerOptions {
  /** Turns one process runs at once (each waits on a model). Default 4. */
  concurrency?: number;
}

const RETRY_LIMIT =
  QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.agentTurn)?.retryLimit ?? 3;

/**
 * The worker's dependencies from the environment: provider keys opened with the engine's vault,
 * live adapters (or the fakes with WEIR_MODEL_PROVIDERS=fake, never in production), the cached
 * price list and the knowledge retriever (D-118, D-122).
 */
export function agentTurnWorkerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
  logger?: Logger,
): AgentTurnDeps {
  const prices = cachedPriceBook(listPricedModels);
  return {
    keys: storedProviderKeys(engineVaultFromEnv(env)),
    adapters: modelAdapterFactoryFromEnv(env),
    fakeProviders: modelProviderMode(env) === 'fake',
    prices: () => prices.get(),
    retriever: knowledgeRetrieverFromEnv(env),
    // D-309: decision agents and Ask Jev.
    jev: jevDepsFromEnv(env),
    clock,
    ...(logger ? { logger } : {}),
  };
}

/** Handles a batch of `agent.turn` jobs (exported for tests). */
export function agentTurnHandler(deps: AgentTurnDeps) {
  return async (
    jobs: { id: string; data: unknown; retryCount?: number; signal?: AbortSignal }[],
  ): Promise<void> => {
    for (const job of jobs) {
      const parsed = agentTurnJobSchema.safeParse(job.data);
      if (!parsed.success) {
        deps.logger?.warn(
          { queue: QUEUE_NAMES.agentTurn, jobId: job.id },
          'dropped a job with an invalid payload',
        );
        continue;
      }
      const outcome = await runAgentTurn(parsed.data, deps, {
        lastAttempt: (job.retryCount ?? 0) >= RETRY_LIMIT,
        signal: job.signal ?? new AbortController().signal,
      });
      deps.logger?.debug(
        { queue: QUEUE_NAMES.agentTurn, turnId: parsed.data.turnId, outcome: outcome.kind },
        'agent turn job done',
      );
    }
  };
}

/** Starts the `agent.turn` worker on a started `boss` (its queue is created with the others). */
export async function registerAgentTurnWorker(
  boss: WorkerBoss,
  deps: AgentTurnDeps,
  options: AgentTurnWorkerOptions = {},
): Promise<void> {
  await boss.work(
    QUEUE_NAMES.agentTurn,
    // As the run queues (workers.ts): bursts and retry backoff (startAfter) are found by polling,
    // which pg-boss relaxes to 30 s while NOTIFY is active; a guest would wait that long.
    {
      localConcurrency: options.concurrency ?? 4,
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 1,
    },
    agentTurnHandler(deps),
  );
}
