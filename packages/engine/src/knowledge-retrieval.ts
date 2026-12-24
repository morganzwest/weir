// Knowledge retrieval for the engine (SPEC FR-52, D-121, D-122): the query embedder over the
// organisation's stored provider keys and the T3.4 adapters, and the retriever the knowledge step
// (T3.7) and agent turns (T3.8) call. Queries are embedded with the model that embedded the chunks
// (`provider/model` on each chunk), never with whatever the organisation uses today; a model whose
// provider is not connected leaves its chunks to full-text matching. With
// WEIR_MODEL_PROVIDERS=fake (never in production) an organisation without a key still gets the
// deterministic fake embedder, as indexing does, so the seed and E2E retrieve without keys.
//
// The key is handed to the adapter only; never logged, returned or put on a span.

import { listPricedModels, type OrgId, type TenantCtx, type WorkspaceId } from '@weir/db';
// The parser-free subpath: the handler registry must stay cheap to import (D-122).
import { builtInEmbeddingsUrl, localQueryVector } from '@weir/knowledge/local';
import { type QueryEmbedder, retrieve } from '@weir/knowledge/retrieve';
import {
  cachedPriceBook,
  type ModelAdapterFactory,
  modelAdapterFactoryFromEnv,
  modelProviderMode,
  type PriceBook,
} from '@weir/providers';
import { parseEmbeddingModelKey, type RetrievalResult } from '@weir/schemas';
import { engineVaultFromEnv } from './connection-store';
import { type ProviderKeyResolver, storedProviderKeys } from './provider-keys';

export interface QueryEmbedderDeps {
  keys: ProviderKeyResolver;
  adapters: ModelAdapterFactory;
  /** WEIR_MODEL_PROVIDERS=fake: the fake embedder for organisations without a key. */
  fakeProviders: boolean;
  prices?: () => Promise<PriceBook>;
  /** D-318: the built-in embeddings container, or null when it is not configured. */
  embeddingsUrl?: string | null;
}

/** Re-exported for callers of the engine package; the parser lives in @weir/schemas (D-318). */
export { parseEmbeddingModelKey };

/**
 * Embeds queries for `orgId` with each chunk model's own provider. Throws ProviderKeyError when the
 * vault is unreachable and ModelProviderError when the provider fails; returns null when the
 * model's provider is not connected (and fakes are off).
 */
export function engineQueryEmbedder(deps: QueryEmbedderDeps, orgId: OrgId): QueryEmbedder {
  return {
    async embed({ modelKey, dimensions, text, signal }) {
      const parsed = parseEmbeddingModelKey(modelKey);
      if (!parsed) return null;
      if (parsed.provider === 'local') {
        // No key; an unreachable container leaves these chunks to word matching.
        return localQueryVector(deps.embeddingsUrl ?? null, text, signal);
      }
      const prices = await deps.prices?.();
      const key = await deps.keys.resolve(orgId, parsed.provider);
      if (!key && !deps.fakeProviders) return null;
      const adapter = deps.adapters(parsed.provider, {
        apiKey: key?.apiKey ?? 'fake',
        ...(key?.endpoint ? { endpoint: key.endpoint } : {}),
        ...(prices ? { prices } : {}),
      });
      if (!adapter.embed) return null;
      const result = await adapter.embed({
        model: parsed.model,
        input: [text],
        // Mistral's size is fixed; the others are asked for the size the chunks were made at.
        ...(parsed.provider === 'mistral' ? {} : { dimensions }),
        signal,
      });
      const vector = result.vectors[0];
      if (!vector || vector.length !== dimensions || !vector.every(Number.isFinite)) return null;
      return vector;
    },
  };
}

/** What the knowledge step and agent turns call. */
export type KnowledgeRetriever = (input: {
  tenant: TenantCtx;
  workspaceId: WorkspaceId;
  sourceIds: readonly string[] | 'all';
  query: string;
  topK: number;
  signal: AbortSignal;
}) => Promise<RetrievalResult>;

/** A retriever over `deps`. */
export function createKnowledgeRetriever(deps: QueryEmbedderDeps): KnowledgeRetriever {
  return ({ tenant, signal, ...input }) =>
    retrieve(tenant, input, engineQueryEmbedder(deps, tenant.orgId), { signal });
}

/**
 * The retriever from the environment, built on first use (nothing reads the environment at
 * import, D-112): keys opened with the engine's vault, live adapters (or the fakes) and the cached
 * price list.
 */
export function knowledgeRetrieverFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): KnowledgeRetriever {
  let retriever: KnowledgeRetriever | undefined;
  return (input) => {
    if (!retriever) {
      const prices = cachedPriceBook(listPricedModels);
      retriever = createKnowledgeRetriever({
        keys: storedProviderKeys(engineVaultFromEnv(env)),
        adapters: modelAdapterFactoryFromEnv(env),
        fakeProviders: modelProviderMode(env) === 'fake',
        prices: () => prices.get(),
        embeddingsUrl: builtInEmbeddingsUrl(env),
      });
    }
    return retriever(input);
  };
}
