// The `knowledge.ingest` worker (SPEC §7.3, FR-51, D-121): picks the organisation's embedding
// model (its setting, or the first connected provider with embeddings), opens the key with the
// provider key resolver, builds the adapter per job and runs `ingestDocument`. When a pass settles,
// it writes `knowledge.indexed` or `knowledge.failed` (actor "Indexer") in the same transaction.
// A malformed payload is logged and dropped; retryable failures throw so pg-boss retries the job
// (retry 3), and the last attempt fails the document instead.

import {
  listPricedModels,
  type OrgId,
  orgSettings,
  providerCredentials,
  type Tx,
  withTenant,
} from '@weir/db';
import {
  adapterEmbedder,
  builtInEmbeddingsUrl,
  type DocumentReader,
  type Embedder,
  type IngestDeps,
  ingestDocument,
  localEmbedder,
  type SourceSettled,
} from '@weir/knowledge';
import { append } from '@weir/ledger';
import {
  cachedPriceBook,
  type ModelAdapterFactory,
  modelAdapterFactoryFromEnv,
  modelProviderMode,
  type PriceBook,
} from '@weir/providers';
import {
  BUILT_IN_EMBEDDING_PROVIDER,
  chooseEmbeddingModel,
  type EmbeddingChoice,
  type EmbeddingProviderId,
  type EmbeddingSetting,
  knowledgeIngestJobSchema,
  QUEUE_DEFINITIONS,
  QUEUE_NAMES,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import { and, eq, inArray } from 'drizzle-orm';
import { engineVaultFromEnv } from './connection-store';
import { type ProviderKeyResolver, storedProviderKeys } from './provider-keys';
import type { Clock } from './types';
import type { WorkerBoss } from './workers';

const ACTOR = { kind: 'system', id: 'indexer', label: 'Indexer' } as const;

export interface KnowledgeWorkerDeps {
  /** Reads a document outside this process, within its limits (ADR 0011). */
  readDocument: DocumentReader;
  keys: ProviderKeyResolver;
  /** `modelAdapterFactoryFromEnv(process.env)`: live adapters, or fakes outside production. */
  adapters: ModelAdapterFactory;
  /**
   * True with WEIR_MODEL_PROVIDERS=fake: an organisation with no usable provider still indexes
   * with the deterministic fake embedder (D-121), so the seed and E2E run without keys.
   */
  fakeProviders: boolean;
  prices?: () => Promise<PriceBook>;
  /** D-318: the built-in embeddings container (WEIR_EMBEDDINGS_URL), or null when not set. */
  embeddingsUrl?: string | null;
  clock: Clock;
  logger?: Logger;
}

export interface KnowledgeWorkerOptions {
  /** Documents one process ingests at once. Default 2; they are read one at a time (ADR 0011). */
  concurrency?: number;
}

/**
 * The worker's dependencies from the environment, except the document reader: provider keys opened with the engine's vault,
 * live adapters (or the fakes with WEIR_MODEL_PROVIDERS=fake, never in production) and the
 * cached price list (D-118).
 */
export function knowledgeWorkerFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
  logger?: Logger,
): Omit<KnowledgeWorkerDeps, 'readDocument'> {
  const prices = cachedPriceBook(listPricedModels);
  return {
    keys: storedProviderKeys(engineVaultFromEnv(env)),
    adapters: modelAdapterFactoryFromEnv(env),
    fakeProviders: modelProviderMode(env) === 'fake',
    prices: () => prices.get(),
    embeddingsUrl: builtInEmbeddingsUrl(env),
    clock,
    ...(logger ? { logger } : {}),
  };
}

const RETRY_LIMIT =
  QUEUE_DEFINITIONS.find((q) => q.name === QUEUE_NAMES.knowledgeIngest)?.retryLimit ?? 3;

/**
 * The organisation's embedding setting and connected providers. The built-in model (D-318) counts
 * as connected when the embeddings container is configured.
 */
async function embeddingChoice(orgId: OrgId, builtIn: boolean): Promise<EmbeddingChoice | null> {
  return withTenant({ orgId, workspaceIds: [], actor: ACTOR }, async (tx) => {
    const [settings] = await tx
      .select({ provider: orgSettings.embeddingProvider, model: orgSettings.embeddingModel })
      .from(orgSettings)
      .where(eq(orgSettings.orgId, orgId));
    const connected = await tx
      .select({ provider: providerCredentials.provider })
      .from(providerCredentials)
      .where(
        and(
          eq(providerCredentials.orgId, orgId),
          eq(providerCredentials.status, 'connected'),
          inArray(providerCredentials.provider, ['openai', 'azure', 'google', 'mistral']),
        ),
      );
    const setting: EmbeddingSetting | null =
      settings?.provider && settings.model
        ? { provider: settings.provider as EmbeddingProviderId, model: settings.model }
        : null;
    const usable = new Set<string>(connected.map((c) => c.provider));
    if (builtIn) usable.add(BUILT_IN_EMBEDDING_PROVIDER);
    return chooseEmbeddingModel(setting, usable);
  });
}

/** Builds the embedder for an organisation, or null when none is usable (D-121). */
function knowledgeEmbedders(
  deps: Pick<
    KnowledgeWorkerDeps,
    'keys' | 'adapters' | 'fakeProviders' | 'prices' | 'embeddingsUrl'
  >,
): (orgId: OrgId) => Promise<Embedder | null> {
  return async (orgId) => {
    const prices = await deps.prices?.();
    const url = deps.embeddingsUrl ?? null;
    const choice = await embeddingChoice(orgId, url !== null);
    if (choice?.provider === BUILT_IN_EMBEDDING_PROVIDER) {
      // Chosen only when configured, so `url` is set; no key, no price (D-318).
      if (url) return localEmbedder(url);
    } else if (choice) {
      // Throws a retryable ProviderKeyError when the vault is unreachable.
      const key = await deps.keys.resolve(orgId, choice.provider);
      if (key) {
        const adapter = deps.adapters(choice.provider, {
          apiKey: key.apiKey,
          ...(key.endpoint ? { endpoint: key.endpoint } : {}),
          ...(prices ? { prices } : {}),
        });
        return adapterEmbedder(adapter, choice);
      }
    }
    if (!deps.fakeProviders) return null;
    const fake = chooseEmbeddingModel(null, new Set(['openai']));
    if (!fake) return null;
    return adapterEmbedder(
      deps.adapters('openai', { apiKey: 'fake', ...(prices ? { prices } : {}) }),
      fake,
    );
  };
}

/** `knowledge.indexed` or `knowledge.failed` for a settled pass (D-95: no person, no content). */
async function recordKnowledgeSettled(
  tx: Tx,
  tenant: Parameters<NonNullable<IngestDeps['onSettled']>>[1],
  settled: SourceSettled,
): Promise<void> {
  const indexed = settled.status === 'indexed';
  await append(tx, tenant, {
    workspaceId: settled.workspaceId,
    type: indexed ? 'knowledge.indexed' : 'knowledge.failed',
    actor: ACTOR,
    subject: { kind: 'knowledge', id: settled.sourceId },
    summary: indexed
      ? `${settled.name} indexed: ${settled.chunks} chunks`
      : `${settled.name} could not be indexed`,
    payload: {
      generation: settled.generation,
      documents: settled.documents,
      indexed: settled.indexed,
      chunks: settled.chunks,
      failed: settled.failed,
      embeddingModel: settled.embeddingModel,
      embeddingTokens: settled.tokens,
      costMicroPence: settled.costMicroPence,
    },
  });
}

/** Creates the queue and starts the `knowledge.ingest` worker on a started `boss`. */
export async function registerKnowledgeWorker(
  boss: WorkerBoss,
  deps: KnowledgeWorkerDeps,
  options: KnowledgeWorkerOptions = {},
): Promise<void> {
  const embedderFor = knowledgeEmbedders(deps);
  const ingestDeps: IngestDeps = {
    readDocument: deps.readDocument,
    embedderFor,
    onSettled: recordKnowledgeSettled,
    now: () => deps.clock.now().toISOString(),
    ...(deps.logger ? { logger: deps.logger } : {}),
  };
  await boss.work(
    QUEUE_NAMES.knowledgeIngest,
    // NOTIFY fetches one job per free slot; the rest of a source's documents and retries sent with
    // startAfter are found by polling, which pg-boss relaxes to 30 s while NOTIFY is active.
    {
      localConcurrency: options.concurrency ?? 2,
      pollingIntervalSeconds: 2,
      notifyPollingIntervalSeconds: 2,
    },
    async (jobs) => {
      for (const job of jobs) {
        const parsed = knowledgeIngestJobSchema.safeParse(job.data);
        if (!parsed.success) {
          deps.logger?.warn(
            { queue: QUEUE_NAMES.knowledgeIngest, jobId: job.id },
            'dropped a job with an invalid payload',
          );
          continue;
        }
        const outcome = await ingestDocument(parsed.data, ingestDeps, {
          lastAttempt: job.retryCount >= RETRY_LIMIT,
          signal: job.signal,
        });
        deps.logger?.debug(
          {
            queue: QUEUE_NAMES.knowledgeIngest,
            sourceId: parsed.data.sourceId,
            documentId: parsed.data.documentId,
            outcome: outcome.kind,
            ...(outcome.kind === 'failed' ? { code: outcome.error } : {}),
          },
          'knowledge job done',
        );
      }
    },
  );
}
