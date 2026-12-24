// One `knowledge.ingest` job (SPEC FR-51, §7.3, D-121): extract, clean, chunk and embed one
// document outside any transaction, then in one transaction (source row locked) replace the
// document's chunks, mark it indexed or failed and recompute the source. The last document of a
// pass settles the source and hands it to `onSettled` (the engine writes the ledger entry there,
// as this package may not import the ledger, D-45). Progress is written as it moves, each change
// followed by a `pg_notify` wake-up so the console updates live (D-105, D-121).
//
// With no usable embedding provider (an Anthropic-only organisation, D-207) the chunks are stored
// without vectors and the document is indexed for keyword search; a re-index after an embedding
// provider is connected adds the vectors.
//
// Idempotent: a job whose generation is behind its source's (re-indexed since), whose source was
// removed or whose document is gone or already settled for that generation does nothing. A synced
// document (D-250) whose content a sync replaced while this job worked (another checksum at
// commit) is left to the job that sync queued. Never logs document text, titles or file names:
// IDs, counts and codes only.

import {
  type KnowledgeDocumentId,
  type KnowledgeSourceId,
  knowledgeChunks,
  knowledgeDocuments,
  knowledgeSources,
  knowledgeSourceTenant,
  newId,
  type OrgId,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { isModelProviderError } from '@weir/providers';
import {
  KNOWLEDGE_LIMITS,
  type KnowledgeDocumentError,
  type KnowledgeIngestJob,
  type KnowledgeMediaType,
  workspaceChannel,
} from '@weir/schemas';
import { type Logger, span } from '@weir/telemetry';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { chunkText, type TextChunk } from './chunk';
import { type EmbedAllResult, type Embedder, EmbeddingShapeError, embedAll } from './embed';
import { ExtractionError, extractDocumentText } from './extract';

/** The system actor of indexing (agents-pages §6 "Indexer"). */
export const INDEXER_ACTOR = { kind: 'system', id: 'indexer', label: 'Indexer' } as const;

/** How a finished pass ended, for the ledger entry the engine writes. */
export interface SourceSettled {
  sourceId: KnowledgeSourceId;
  workspaceId: WorkspaceId;
  name: string;
  status: 'indexed' | 'failed';
  generation: number;
  documents: number;
  indexed: number;
  failed: { documentId: KnowledgeDocumentId; error: KnowledgeDocumentError }[];
  chunks: number;
  embeddingModel: string | null;
  tokens: number;
  costMicroPence: number | null;
}

export interface IngestDeps {
  /**
   * The organisation's embedding model, ready to call, or null when no provider with embeddings
   * is usable (D-121). May throw a retryable error (for example the vault is unreachable).
   */
  embedderFor(orgId: OrgId): Promise<Embedder | null>;
  /** Runs in the settling transaction when a pass finishes (ledger entry). */
  onSettled?(tx: Tx, tenant: TenantCtx, settled: SourceSettled): Promise<void>;
  /** ISO 8601 now (injected clock). */
  now(): string;
  logger?: Logger;
}

export interface IngestAttempt {
  /** No retry follows a failure of this attempt (provider errors then fail the document). */
  lastAttempt: boolean;
  signal: AbortSignal;
}

export type IngestOutcome =
  | { kind: 'stale' }
  | { kind: 'indexed'; chunks: number; settled: SourceSettled | null }
  | { kind: 'failed'; error: KnowledgeDocumentError; settled: SourceSettled | null };

interface LoadedDocument {
  sourceName: string;
  title: string;
  mediaType: KnowledgeMediaType;
  content: Uint8Array;
  /** The content this job read; the commit checks it is still the stored one (D-250). */
  checksum: string | null;
}

const notify = (tx: Tx, workspaceId: WorkspaceId, sourceId: KnowledgeSourceId) =>
  tx.execute(
    sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify({ t: 'knowledge', id: sourceId })})`,
  );

/**
 * Locks the source and checks the job is still current. With `checksum`, the document must still
 * hold the content the job read (a plug-in sync may have replaced it meanwhile, D-250).
 */
async function lockCurrent(tx: Tx, job: KnowledgeIngestJob, checksum?: string | null) {
  const [source] = await tx
    .select({
      name: knowledgeSources.name,
      generation: knowledgeSources.indexGeneration,
      deletedAt: knowledgeSources.deletedAt,
    })
    .from(knowledgeSources)
    .where(eq(knowledgeSources.id, job.sourceId as KnowledgeSourceId))
    .for('update');
  if (!source || source.deletedAt || source.generation !== job.generation) return null;
  const [document] = await tx
    .select({
      status: knowledgeDocuments.status,
      generation: knowledgeDocuments.generation,
      checksum: knowledgeDocuments.checksum,
    })
    .from(knowledgeDocuments)
    .where(
      and(
        eq(knowledgeDocuments.id, job.documentId as KnowledgeDocumentId),
        eq(knowledgeDocuments.sourceId, job.sourceId as KnowledgeSourceId),
      ),
    );
  if (!document || document.generation !== job.generation) return null;
  if (document.status === 'indexed' || document.status === 'failed') return null;
  if (checksum !== undefined && document.checksum !== checksum) return null;
  return { source, document };
}

/** Source progress: the mean of its documents' progress. Only while indexing this generation. */
async function writeProgress(
  tx: Tx,
  job: KnowledgeIngestJob,
  workspaceId: WorkspaceId,
  progress: number,
): Promise<void> {
  const documentId = job.documentId as KnowledgeDocumentId;
  const sourceId = job.sourceId as KnowledgeSourceId;
  await tx
    .update(knowledgeDocuments)
    .set({ status: 'indexing', progress })
    .where(
      and(
        eq(knowledgeDocuments.id, documentId),
        eq(knowledgeDocuments.generation, job.generation),
        inArray(knowledgeDocuments.status, ['queued', 'indexing']),
      ),
    );
  await tx.execute(sql`
    update knowledge_sources s
       set progress = coalesce((select floor(avg(d.progress))::int from knowledge_documents d
                                 where d.source_id = s.id), 0)
     where s.id = ${sourceId} and s.status = 'indexing' and s.index_generation = ${job.generation}
       and s.deleted_at is null`);
  await notify(tx, workspaceId, sourceId);
}

/** Recomputes the source; settles it when no document of the pass is still waiting. */
async function finishSource(
  tx: Tx,
  tenant: TenantCtx,
  job: KnowledgeIngestJob,
  workspaceId: WorkspaceId,
  name: string,
  deps: IngestDeps,
): Promise<SourceSettled | null> {
  const sourceId = job.sourceId as KnowledgeSourceId;
  const docs = await tx
    .select({
      id: knowledgeDocuments.id,
      status: knowledgeDocuments.status,
      error: knowledgeDocuments.error,
      progress: knowledgeDocuments.progress,
      tokens: knowledgeDocuments.embeddingTokens,
      cost: knowledgeDocuments.embeddingCostMicroPence,
    })
    .from(knowledgeDocuments)
    .where(eq(knowledgeDocuments.sourceId, sourceId));
  const [count] = await tx
    .select({ chunks: sql<number>`count(*)::int` })
    .from(knowledgeChunks)
    .where(eq(knowledgeChunks.sourceId, sourceId));
  const chunks = count?.chunks ?? 0;
  const pending = docs.some((d) => d.status === 'queued' || d.status === 'indexing');
  const progress = docs.length
    ? Math.floor(docs.reduce((sum, d) => sum + d.progress, 0) / docs.length)
    : 100;
  if (pending) {
    await tx
      .update(knowledgeSources)
      .set({ progress, docCount: docs.length, chunkCount: chunks })
      .where(eq(knowledgeSources.id, sourceId));
    await notify(tx, workspaceId, sourceId);
    return null;
  }
  const indexed = docs.filter((d) => d.status === 'indexed');
  const failed = docs
    .filter((d) => d.status === 'failed')
    .map((d) => ({
      documentId: d.id,
      error: (d.error ?? 'unreadable') as KnowledgeDocumentError,
    }));
  // The model of most of the source's chunks (this pass's and those a failed document kept),
  // newest on a tie. Retrieval embeds the query once per model, so a mixed index still answers;
  // the Knowledge page flags it as needing a re-index (D-128).
  const [modelRow] = await tx
    .select({
      model: knowledgeChunks.embeddingModel,
      dimensions: knowledgeChunks.embeddingDimensions,
    })
    .from(knowledgeChunks)
    .where(eq(knowledgeChunks.sourceId, sourceId))
    .groupBy(knowledgeChunks.embeddingModel, knowledgeChunks.embeddingDimensions)
    .orderBy(sql`count(*) desc`, sql`max(${knowledgeChunks.createdAt}) desc`)
    .limit(1);
  const status = indexed.length > 0 ? 'indexed' : 'failed';
  let cost: number | null = 0;
  for (const d of indexed) cost = cost === null || d.cost === null ? null : cost + d.cost;
  const settled: SourceSettled = {
    sourceId,
    workspaceId,
    name,
    status,
    generation: job.generation,
    documents: docs.length,
    indexed: indexed.length,
    failed,
    chunks,
    embeddingModel: modelRow?.model ?? null,
    tokens: indexed.reduce((sum, d) => sum + d.tokens, 0),
    costMicroPence: cost,
  };
  await tx
    .update(knowledgeSources)
    .set({
      status,
      progress: 100,
      docCount: docs.length,
      chunkCount: chunks,
      lastSyncedAt: deps.now(),
      embeddingModel: modelRow?.model ?? null,
      embeddingDimensions: modelRow?.dimensions ?? null,
    })
    .where(eq(knowledgeSources.id, sourceId));
  await deps.onSettled?.(tx, tenant, settled);
  await notify(tx, workspaceId, sourceId);
  return settled;
}

async function settleFailed(
  tenant: TenantCtx,
  job: KnowledgeIngestJob,
  workspaceId: WorkspaceId,
  error: KnowledgeDocumentError,
  deps: IngestDeps,
  checksum: string | null,
): Promise<IngestOutcome> {
  return withTenant(tenant, async (tx) => {
    const current = await lockCurrent(tx, job, checksum);
    if (!current) return { kind: 'stale' };
    // The document's previous chunks (if any) stay retrievable until a pass replaces them.
    await tx
      .update(knowledgeDocuments)
      .set({ status: 'failed', error, progress: 100 })
      .where(eq(knowledgeDocuments.id, job.documentId as KnowledgeDocumentId));
    const settled = await finishSource(tx, tenant, job, workspaceId, current.source.name, deps);
    return { kind: 'failed', error, settled };
  });
}

/**
 * The stored code for an embedding failure (R5, D-213): a refused key and an exhausted quota get
 * their own codes so the console can say what to fix; everything else is `embedding_failed`.
 */
function embeddingFailureCode(error: unknown): KnowledgeDocumentError {
  if (!isModelProviderError(error)) return 'embedding_failed';
  if (error.kind === 'auth') return 'embedding_key_refused';
  if (error.kind === 'rate_limit' && !error.retryable) return 'embedding_over_limit';
  return 'embedding_failed';
}

/** An error that says it is not retryable (ModelProviderError, the engine's ProviderKeyError). */
const notRetryable = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'retryable' in error &&
  (error as { retryable: unknown }).retryable === false;

/** Processes one `knowledge.ingest` job. Throws only for retryable failures. */
export async function ingestDocument(
  job: KnowledgeIngestJob,
  deps: IngestDeps,
  attempt: IngestAttempt,
): Promise<IngestOutcome> {
  const where = await knowledgeSourceTenant(job.sourceId);
  if (!where) return { kind: 'stale' };
  const { orgId, workspaceId } = where;
  const tenant: TenantCtx = { orgId, workspaceIds: [workspaceId], actor: INDEXER_ACTOR };
  return span(
    'knowledge.ingest',
    {
      orgId,
      workspaceId,
      'weir.knowledge.source_id': job.sourceId,
      'weir.knowledge.document_id': job.documentId,
    },
    async (s) => {
      const loaded = await withTenant(tenant, async (tx): Promise<LoadedDocument | null> => {
        const current = await lockCurrent(tx, job);
        if (!current) return null;
        const [doc] = await tx
          .select({
            title: knowledgeDocuments.title,
            mediaType: knowledgeDocuments.mediaType,
            content: knowledgeDocuments.content,
            checksum: knowledgeDocuments.checksum,
          })
          .from(knowledgeDocuments)
          .where(eq(knowledgeDocuments.id, job.documentId as KnowledgeDocumentId));
        // A synced file without content (not readable, too large) is never queued (D-251).
        if (!doc?.content) return null;
        await writeProgress(tx, job, workspaceId, 5);
        return {
          sourceName: current.source.name,
          title: doc.title,
          mediaType: doc.mediaType as KnowledgeMediaType,
          content: doc.content,
          checksum: doc.checksum,
        };
      });
      if (!loaded) return { kind: 'stale' };

      let chunks: TextChunk[];
      let textChars: number;
      try {
        const text = await extractDocumentText(loaded.content, loaded.mediaType);
        textChars = text.length;
        chunks = chunkText(text, { title: loaded.title });
        if (chunks.length === 0) throw new ExtractionError('empty');
        if (chunks.length > KNOWLEDGE_LIMITS.maxChunksPerDocument) {
          throw new ExtractionError('too_long');
        }
      } catch (error) {
        if (!(error instanceof ExtractionError)) {
          // A parser crash: retried, and the last attempt fails the document as unreadable so
          // the pass still settles (never left indexing).
          if (attempt.signal.aborted || !attempt.lastAttempt) throw error;
          s.setAttribute('error.type', 'unreadable');
          deps.logger?.warn(
            {
              sourceId: job.sourceId,
              documentId: job.documentId,
              err: error instanceof Error ? { name: error.name } : {},
            },
            'knowledge extraction crashed',
          );
          return settleFailed(tenant, job, workspaceId, 'unreadable', deps, loaded.checksum);
        }
        s.setAttribute('error.type', error.code);
        deps.logger?.info(
          { sourceId: job.sourceId, documentId: job.documentId, code: error.code },
          'knowledge document could not be read',
        );
        return settleFailed(tenant, job, workspaceId, error.code, deps, loaded.checksum);
      }
      s.setAttribute('weir.knowledge.chunks', chunks.length);
      await withTenant(tenant, (tx) => writeProgress(tx, job, workspaceId, 20));

      let embedder: Embedder | null;
      try {
        embedder = await deps.embedderFor(orgId);
      } catch (error) {
        // The key could not be opened (vault unreachable, key unreadable): retried while it may
        // help, then the document fails so the pass settles (never left indexing).
        if (attempt.signal.aborted) throw error;
        const final = attempt.lastAttempt || notRetryable(error);
        s.setAttribute('error.type', 'embedding_failed');
        deps.logger?.warn(
          {
            sourceId: job.sourceId,
            documentId: job.documentId,
            final,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'knowledge embedding provider could not be opened',
        );
        if (!final) throw error;
        return settleFailed(tenant, job, workspaceId, 'embedding_failed', deps, loaded.checksum);
      }
      // D-207: with no provider with embeddings connected, the chunks are stored for keyword
      // search only (no vectors, no tokens, no cost).
      s.setAttribute('weir.knowledge.keyword_only', embedder === null);
      let embedded: EmbedAllResult | null = null;
      try {
        embedded = embedder
          ? await embedAll(
              embedder,
              chunks.map((c) => `${c.title}\n\n${c.text}`),
              {
                signal: attempt.signal,
                onBatch: (done) =>
                  withTenant(tenant, (tx) =>
                    writeProgress(tx, job, workspaceId, 20 + Math.floor(done * 75)),
                  ),
              },
            )
          : null;
      } catch (error) {
        if (attempt.signal.aborted) throw error;
        const final =
          attempt.lastAttempt || error instanceof EmbeddingShapeError || notRetryable(error);
        s.setAttribute('error.type', 'embedding_failed');
        deps.logger?.warn(
          {
            sourceId: job.sourceId,
            documentId: job.documentId,
            final,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'knowledge embedding failed',
        );
        if (!final) throw error;
        return settleFailed(
          tenant,
          job,
          workspaceId,
          embeddingFailureCode(error),
          deps,
          loaded.checksum,
        );
      }

      return withTenant(tenant, async (tx): Promise<IngestOutcome> => {
        const current = await lockCurrent(tx, job, loaded.checksum);
        if (!current) return { kind: 'stale' };
        const documentId = job.documentId as KnowledgeDocumentId;
        const sourceId = job.sourceId as KnowledgeSourceId;
        await tx.delete(knowledgeChunks).where(eq(knowledgeChunks.documentId, documentId));
        const rows = chunks.map((chunk, i) => ({
          id: newId('chk'),
          orgId,
          workspaceId,
          sourceId,
          documentId,
          ordinal: chunk.ordinal,
          title: chunk.title,
          text: chunk.text,
          tokens: Math.max(1, chunk.tokens),
          embedding: embedded ? (embedded.vectors[i] ?? []) : null,
          embeddingModel: embedded && embedder ? embedder.modelKey : null,
          embeddingDimensions: embedded && embedder ? embedder.dimensions : null,
        }));
        // Keeps each statement well under Postgres's 65,535 parameters.
        for (let i = 0; i < rows.length; i += 200) {
          await tx.insert(knowledgeChunks).values(rows.slice(i, i + 200));
        }
        await tx
          .update(knowledgeDocuments)
          .set({
            status: 'indexed',
            error: null,
            progress: 100,
            chunkCount: rows.length,
            textChars,
            embeddingTokens: embedded?.tokens ?? 0,
            embeddingCostMicroPence: embedded ? embedded.costMicroPence : 0,
            indexedAt: deps.now(),
          })
          .where(eq(knowledgeDocuments.id, documentId));
        const settled = await finishSource(tx, tenant, job, workspaceId, current.source.name, deps);
        return { kind: 'indexed', chunks: rows.length, settled };
      });
    },
  );
}
