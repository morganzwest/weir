// Hybrid retrieval (SPEC FR-52, FR-55, D-121, D-122): pgvector cosine distance and Postgres full
// text over the chunks of the sources in scope, fused with reciprocal rank fusion, top K.
//
// - Scope: only the sources asked for (or every source of the workspace when the caller says
//   `all`), only in the caller's workspace, never removed ones. RLS limits rows to the tenant.
// - ACL (FR-55): a chunk is only retrievable when its document's `acl.readable` is not `false`
//   (plug-in sync mirrors whether the connection could read the document; uploads are `{}`).
// - Vectors: chunks are compared only with a query embedded by their own model (D-121), so the
//   query is embedded once per model in scope. A model that cannot be used now (its provider is
//   not connected) leaves its chunks to full-text matching, and the result says so. Chunks
//   indexed with no embedding provider (D-207) have no vector and are matched by words only.
// - Full text: the query's words OR-ed (the `english` configuration stems them and drops stop
//   words, as the generated `tsv`), ranked by `ts_rank` with titles weighted above text.
// - Fusion: RRF with k = 60 over the two lists; the score shown is divided by the best possible
//   score with the lists that ran, so it is 0 to 1 (D-122).
//
// Read only, no transaction is held while the query is embedded. This module is also exported as
// `@weir/knowledge/retrieve` for the console's Test retrieval (core may import it, D-122), so it
// imports neither the parsers nor the provider adapters. Never logs the query or chunk text.

import { type TenantCtx, type WorkspaceId, withTenant } from '@weir/db';
import {
  KNOWLEDGE_VECTOR_DIMENSIONS,
  RETRIEVAL,
  type RetrievalResult,
  type RetrievedChunk,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { sql } from 'drizzle-orm';

/** Embeds the query for one embedding model of the chunks in scope. */
export interface QueryEmbedder {
  /**
   * The query's vector for chunks made by `modelKey` (`provider/model`) at `dimensions`, or null
   * when that model cannot be used now (no connected provider for it). The vector may be shorter
   * than 1,536 (it is zero-padded here). Provider errors are thrown as they are.
   */
  embed(input: {
    modelKey: string;
    dimensions: number;
    text: string;
    signal: AbortSignal;
  }): Promise<number[] | null>;
}

export interface RetrieveInput {
  workspaceId: WorkspaceId;
  /** Sources to search (`ks_…`), or `all` for every source of the workspace. */
  sourceIds: readonly string[] | 'all';
  query: string;
  /** 1 to RETRIEVAL.maxTopK. */
  topK: number;
}

/** A vector or full-text candidate list, best first. */
type RankedList = readonly string[];

/** The query's distinct words for full-text search (letters and digits only, lower case). */
export function queryTerms(query: string): string[] {
  const words = new Set<string>();
  for (const match of query
    .slice(0, RETRIEVAL.maxQueryChars)
    .toLowerCase()
    .normalize('NFKC')
    .matchAll(/[\p{L}\p{N}]+/gu)) {
    words.add(match[0]);
    if (words.size >= RETRIEVAL.maxQueryTerms) break;
  }
  return [...words];
}

/**
 * A `to_tsquery` text matching any of `terms`. Each term is quoted; terms hold only letters and
 * digits, so no query syntax can be injected.
 */
export function tsQueryText(terms: readonly string[]): string {
  return terms.map((term) => `'${term}'`).join(' | ');
}

/**
 * Reciprocal rank fusion of ranked lists: score(d) = sum over lists of 1 / (k + rank). Returns
 * every candidate with its fused score normalised by the best possible (first in every list),
 * best first, ties by chunk ID so results are stable.
 */
export function fuseRanks(
  lists: readonly RankedList[],
  k: number = RETRIEVAL.rrfK,
): { id: string; score: number; ranks: (number | null)[] }[] {
  const active = lists.filter((list) => list.length > 0);
  if (active.length === 0) return [];
  const best = active.length / (k + 1);
  const byId = new Map<string, { raw: number; ranks: (number | null)[] }>();
  lists.forEach((list, listIndex) => {
    list.forEach((id, i) => {
      let entry = byId.get(id);
      if (!entry) {
        entry = { raw: 0, ranks: lists.map(() => null) };
        byId.set(id, entry);
      }
      if (entry.ranks[listIndex] !== null) return;
      entry.ranks[listIndex] = i + 1;
      entry.raw += 1 / (k + i + 1);
    });
  });
  return [...byId.entries()]
    .map(([id, entry]) => ({ id, score: entry.raw / best, ranks: entry.ranks }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const vectorLiteral = (vector: readonly number[]) => {
  const padded = new Array<number>(KNOWLEDGE_VECTOR_DIMENSIONS).fill(0);
  for (let i = 0; i < vector.length && i < KNOWLEDGE_VECTOR_DIMENSIONS; i++) {
    const value = vector[i] ?? 0;
    padded[i] = Number.isFinite(value) ? value : 0;
  }
  return `[${padded.join(',')}]`;
};

const textArray = (values: readonly string[]) =>
  sql`${`{${values.map((v) => `"${v}"`).join(',')}}`}::text[]`;

/** FR-55: chunks of documents the connection could not read are never retrievable. */
const ACL_READABLE = sql`(d.acl -> 'readable') is distinct from 'false'::jsonb`;

const EMPTY = (sourceIds: string[], mode: RetrievalResult['mode']): RetrievalResult => ({
  chunks: [],
  sourceIds,
  mode,
  keywordOnlyModels: [],
});

const ID_PATTERN = /^ks_[0-9a-z]{26}$/;

/**
 * Retrieves the `topK` most relevant chunks for `query` from the sources in scope (FR-52). Runs as
 * `tenant`; the workspace must be one of the tenant's.
 */
export function retrieve(
  tenant: TenantCtx,
  input: RetrieveInput,
  embedder: QueryEmbedder,
  options: { signal: AbortSignal },
): Promise<RetrievalResult> {
  return span(
    'knowledge.retrieve',
    { orgId: tenant.orgId, workspaceId: input.workspaceId },
    async (s) => {
      const result = await retrieveUntraced(tenant, input, embedder, options);
      // Counts and the mode only: never the query or chunk text.
      s.setAttribute('weir.knowledge.sources', result.sourceIds.length);
      s.setAttribute('weir.knowledge.chunks', result.chunks.length);
      s.setAttribute('weir.knowledge.mode', result.mode);
      return result;
    },
  );
}

async function retrieveUntraced(
  tenant: TenantCtx,
  input: RetrieveInput,
  embedder: QueryEmbedder,
  options: { signal: AbortSignal },
): Promise<RetrievalResult> {
  const topK = Math.max(1, Math.min(RETRIEVAL.maxTopK, Math.floor(input.topK)));
  const query = input.query.slice(0, RETRIEVAL.maxQueryChars).trim();
  const wanted =
    input.sourceIds === 'all' ? null : input.sourceIds.filter((id) => ID_PATTERN.test(id));
  if (wanted !== null && wanted.length === 0) return EMPTY([], 'none');
  if (!tenant.workspaceIds.includes(input.workspaceId)) return EMPTY([], 'none');

  // 1. The sources in scope and the embedding models of their chunks.
  const scope = await withTenant(tenant, async (tx) => {
    const sources = await tx.execute<{ id: string }>(sql`
      select s.id from knowledge_sources s
       where s.workspace_id = ${input.workspaceId} and s.deleted_at is null
         ${wanted === null ? sql`` : sql`and s.id = any(${textArray(wanted)})`}
       order by s.id`);
    const ids = sources.rows.map((r) => r.id);
    if (ids.length === 0) return { ids, hasChunks: false, models: [] };
    // Keyword-only chunks (no embedding provider when indexed, D-207) have no model.
    const models = await tx.execute<{ model: string | null; dimensions: number | null }>(sql`
      select c.embedding_model as model, c.embedding_dimensions as dimensions
        from knowledge_chunks c
       where c.source_id = any(${textArray(ids)})
       group by 1, 2
       order by 1, 2`);
    return {
      ids,
      hasChunks: models.rows.length > 0,
      models: models.rows.flatMap((r) =>
        r.model !== null && r.dimensions !== null
          ? [{ model: r.model, dimensions: r.dimensions }]
          : [],
      ),
    };
  });
  if (scope.ids.length === 0 || !scope.hasChunks) return EMPTY(scope.ids, 'none');
  if (query === '') return EMPTY(scope.ids, 'hybrid');

  // 2. The query embedded once per model, outside any transaction.
  const vectors: { model: string; dimensions: number; vector: number[] }[] = [];
  const keywordOnlyModels: string[] = [];
  for (const { model, dimensions } of scope.models) {
    const vector = await embedder.embed({
      modelKey: model,
      dimensions,
      text: query,
      signal: options.signal,
    });
    if (vector && vector.length > 0) vectors.push({ model, dimensions, vector });
    else keywordOnlyModels.push(model);
  }
  const terms = queryTerms(query);

  // 3. Both candidate lists, fused, and the winners' details.
  return withTenant(tenant, async (tx) => {
    const sourceArray = textArray(scope.ids);
    // Filtered HNSW scans keep going until enough rows pass the filter (pgvector 0.8).
    await tx.execute(sql`select set_config('hnsw.iterative_scan', 'relaxed_order', true),
                                set_config('hnsw.ef_search', '100', true)`);
    const vectorHits: { id: string; distance: number }[] = [];
    for (const { model, dimensions, vector } of vectors) {
      const rows = await tx.execute<{ id: string; distance: number }>(sql`
        select c.id, (c.embedding <=> ${vectorLiteral(vector)}::vector)::float8 as distance
          from knowledge_chunks c
          join knowledge_documents d on d.id = c.document_id
         where c.source_id = any(${sourceArray})
           and c.embedding_model = ${model} and c.embedding_dimensions = ${dimensions}
           and ${ACL_READABLE}
         order by c.embedding <=> ${vectorLiteral(vector)}::vector
         limit ${RETRIEVAL.candidates}`);
      vectorHits.push(...rows.rows);
    }
    // relaxed_order: re-sort exactly; several models merge by distance (D-122).
    vectorHits.sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1));
    const vectorList = vectorHits.slice(0, RETRIEVAL.candidates).map((h) => h.id);

    let textList: string[] = [];
    if (terms.length > 0) {
      const rows = await tx.execute<{ id: string }>(sql`
        with q as (select to_tsquery('english', ${tsQueryText(terms)}) as query)
        select c.id
          from knowledge_chunks c
          join knowledge_documents d on d.id = c.document_id, q
         where c.source_id = any(${sourceArray})
           and c.tsv @@ q.query
           and ${ACL_READABLE}
         order by ts_rank(c.tsv, q.query, 1) desc, c.id
         limit ${RETRIEVAL.candidates}`);
      textList = rows.rows.map((r) => r.id);
    }

    const fused = fuseRanks([vectorList, textList]).slice(0, topK);
    const mode: RetrievalResult['mode'] = vectors.length > 0 ? 'hybrid' : 'keyword';
    if (fused.length === 0) return { chunks: [], sourceIds: scope.ids, mode, keywordOnlyModels };

    const details = await tx.execute<{
      id: string;
      source_id: string;
      source_name: string;
      document_id: string;
      document_title: string;
      title: string;
      text: string;
    }>(sql`
      select c.id, c.source_id, s.name as source_name, c.document_id, d.title as document_title,
             c.title, c.text
        from knowledge_chunks c
        join knowledge_documents d on d.id = c.document_id
        join knowledge_sources s on s.id = c.source_id
       where c.id = any(${textArray(fused.map((f) => f.id))})`);
    const byId = new Map(details.rows.map((row) => [row.id, row]));
    const chunks: RetrievedChunk[] = [];
    for (const hit of fused) {
      const row = byId.get(hit.id);
      if (!row) continue;
      chunks.push({
        id: row.id,
        sourceId: row.source_id,
        sourceName: row.source_name,
        documentId: row.document_id,
        documentTitle: row.document_title,
        title: row.title,
        text: row.text,
        score: Math.round(hit.score * 1000) / 1000,
        vectorRank: hit.ranks[0] ?? null,
        textRank: hit.ranks[1] ?? null,
      });
    }
    return { chunks, sourceIds: scope.ids, mode, keywordOnlyModels };
  });
}
