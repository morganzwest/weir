// The Knowledge page's "Test retrieval" (SPEC FR-52, FR-53, agents-pages §6, D-122): the same
// hybrid retrieval an agent gets (`@weir/knowledge/retrieve`), over one source or every source
// of the workspace, top 4. Every member may test, as it reads only what the Knowledge page shows.
//
// The query is embedded with each chunk model's own provider: the key is opened here with the
// vault and handed to the adapter the app wires in (core may not import the provider adapters,
// D-45), and never logged, returned or stored. A provider that is not connected leaves its chunks
// to full-text matching; with WEIR_MODEL_PROVIDERS=fake (`fakeProviders`) the fake embedder
// stands in for a missing key, as for indexing (D-121). Test queries are not stored or logged.

import {
  isId,
  knowledgeSources,
  type OrgId,
  providerCredentials,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { localQueryVector } from '@weir/knowledge/local';
import { type QueryEmbedder, retrieve } from '@weir/knowledge/retrieve';
import {
  type EmbeddingProviderId,
  NotFound,
  ProviderError,
  parseEmbeddingModelKey,
  providerSecretPurpose,
  RETRIEVAL,
  RETRIEVAL_COPY,
  type RetrievalResult,
  testRetrievalInputSchema,
  ValidationFailed,
} from '@weir/schemas';
import type { Vault } from '@weir/vault';
import { and, eq, isNull } from 'drizzle-orm';
import { assertKnowledgeWorkspace, type KnowledgeActor } from './access';

/** The part of a model adapter retrieval uses (structurally the T3.4 `ModelAdapter`). */
export interface QueryEmbeddingAdapter {
  embed?(request: {
    model: string;
    input: string[];
    dimensions?: number;
    signal: AbortSignal;
  }): Promise<{ vectors: number[][] }>;
}

/** Embedding providers reached with an organisation's key (all but the built-in model). */
export type KeyedEmbeddingProviderId = Exclude<EmbeddingProviderId, 'local'>;

export interface KnowledgeRetrievalDeps {
  vault: Vault;
  /** Builds an adapter for a provider and key (the app passes the provider adapter factory). */
  adapters(
    provider: KeyedEmbeddingProviderId,
    options: { apiKey: string; endpoint?: string },
  ): QueryEmbeddingAdapter;
  /** D-318: the built-in embeddings container, or null when it is not configured. */
  embeddingsUrl?: string | null;
  /** WEIR_MODEL_PROVIDERS=fake: organisations without a key use the fake embedder. */
  fakeProviders: boolean;
  /** Longest a test may take. Default 15 s. */
  timeoutMs?: number;
}

/** The organisation's stored key for `provider`, opened; null when not connected. */
async function openKey(
  orgId: OrgId,
  provider: KeyedEmbeddingProviderId,
  vault: Vault,
): Promise<{ apiKey: string; endpoint: string | null } | null> {
  const [row] = await withTenant(
    { orgId, workspaceIds: [], actor: { kind: 'system', id: 'knowledge', label: 'Knowledge' } },
    (tx) =>
      tx
        .select({
          status: providerCredentials.status,
          encryptedKey: providerCredentials.encryptedKey,
          endpoint: providerCredentials.endpoint,
        })
        .from(providerCredentials)
        .where(
          and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.provider, provider)),
        ),
  );
  if (row?.status !== 'connected' || !row.encryptedKey) return null;
  try {
    const apiKey = await vault.decrypt(
      { orgId, purpose: providerSecretPurpose(provider) },
      row.encryptedKey,
    );
    return { apiKey, endpoint: row.endpoint };
  } catch {
    // The key cannot be opened now: compare these chunks by words only.
    return null;
  }
}

/** The query embedder for the console (D-122). */
export function consoleQueryEmbedder(deps: KnowledgeRetrievalDeps, orgId: OrgId): QueryEmbedder {
  return {
    async embed({ modelKey, dimensions, text, signal }) {
      const parsed = parseEmbeddingModelKey(modelKey);
      if (!parsed) return null;
      const { model } = parsed;
      if (parsed.provider === 'local') {
        // No key; an unreachable container leaves these chunks to word matching.
        return localQueryVector(deps.embeddingsUrl ?? null, text, signal);
      }
      const provider: KeyedEmbeddingProviderId = parsed.provider;
      const key = await openKey(orgId, provider, deps.vault);
      if (!key && !deps.fakeProviders) return null;
      const adapter = deps.adapters(provider, {
        apiKey: key?.apiKey ?? 'fake',
        ...(key?.endpoint ? { endpoint: key.endpoint } : {}),
      });
      if (!adapter.embed) return null;
      const result = await adapter.embed({
        model,
        input: [text],
        ...(provider === 'mistral' ? {} : { dimensions }),
        signal,
      });
      const vector = result.vectors[0];
      if (!vector || vector.length !== dimensions || !vector.every(Number.isFinite)) return null;
      return vector;
    },
  };
}

/**
 * Test retrieval (FR-53): the top 4 chunks an agent with these sources would get for `input`.
 * Throws ValidationFailed for an empty question, NotFound for a source that is not in the
 * workspace (or was removed), ProviderError when the embedding provider failed (its own fixed copy, R5).
 */
export async function testKnowledgeRetrieval(
  actor: KnowledgeActor,
  workspaceId: WorkspaceId,
  input: unknown,
  deps: KnowledgeRetrievalDeps,
): Promise<RetrievalResult> {
  assertKnowledgeWorkspace(actor, workspaceId);
  const parsed = testRetrievalInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ValidationFailed(issue?.message ?? RETRIEVAL_COPY.emptyQuery, [
      ...parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    ]);
  }
  const { query, sourceId } = parsed.data;
  if (sourceId !== null) {
    if (!isId('ks', sourceId)) throw new NotFound(RETRIEVAL_COPY.sourceGone);
    const [source] = await withTenant(actor.tenant, (tx) =>
      tx
        .select({ id: knowledgeSources.id })
        .from(knowledgeSources)
        .where(
          and(
            eq(knowledgeSources.id, sourceId),
            eq(knowledgeSources.workspaceId, workspaceId),
            isNull(knowledgeSources.deletedAt),
          ),
        ),
    );
    if (!source) throw new NotFound(RETRIEVAL_COPY.sourceGone);
  }
  try {
    return await retrieve(
      actor.tenant,
      {
        workspaceId,
        sourceIds: sourceId === null ? 'all' : [sourceId],
        query,
        topK: RETRIEVAL.consoleTopK,
      },
      consoleQueryEmbedder(deps, actor.tenant.orgId),
      { signal: AbortSignal.timeout(deps.timeoutMs ?? 15_000) },
    );
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new ProviderError(RETRIEVAL_COPY.unavailable);
    }
    throw error;
  }
}
