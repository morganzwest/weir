// Hybrid knowledge retrieval (SPEC FR-52, FR-53, FR-55, §6.3 `knowledge`, D-121, D-122): the
// tuning constants, the result shape shared by the knowledge step, agent turns and the Knowledge
// page's "Test retrieval" card, the console's input and its copy.

import { z } from 'zod';
import { typeIdString } from './event';

/** Retrieval tuning (D-122). */
export const RETRIEVAL = {
  /** Reciprocal rank fusion constant (Cormack et al.): score = sum of 1 / (k + rank). */
  rrfK: 60,
  /** Candidates each list (vector, full text) contributes before fusion. */
  candidates: 50,
  /** Chunks the Test retrieval card shows (prototype k = 4). */
  consoleTopK: 4,
  /** FR-52 top K bounds (the knowledge step allows 1 to 20). */
  maxTopK: 20,
  /** Characters of a query; longer queries are cut. */
  maxQueryChars: 2000,
  /** Distinct words of a query used for full-text search. */
  maxQueryTerms: 32,
} as const;

/** One retrieved chunk (FR-52: chunk ID, title, text, score). */
export interface RetrievedChunk {
  /** `chk_…`, recorded with every agent decision. */
  id: string;
  sourceId: string;
  sourceName: string;
  documentId: string;
  documentTitle: string;
  /** The chunk's heading (or its document's title). */
  title: string;
  text: string;
  /**
   * Relevance from 0 to 1: the RRF score divided by the best score possible with the lists that
   * ran, so 1 means first in every list (D-122). Rounded to 3 decimals.
   */
  score: number;
  /** 1-based rank in the vector list, or null when not among its candidates. */
  vectorRank: number | null;
  /** 1-based rank in the full-text list, or null when it did not match the words. */
  textRank: number | null;
}

/** What a retrieval returns. */
export interface RetrievalResult {
  chunks: RetrievedChunk[];
  /** Sources searched (in scope, in the workspace, not removed). */
  sourceIds: string[];
  /**
   * `hybrid` when vectors and words were both compared; `keyword` when no chunk in scope could be
   * compared by vector (its embedding model's provider is not connected); `none` when the scope
   * has no indexed chunks.
   */
  mode: 'hybrid' | 'keyword' | 'none';
  /** Embedding models (`provider/model`) whose chunks were matched by words only. */
  keywordOnlyModels: string[];
}

/** The Knowledge page's Test retrieval input (FR-53). `sourceId` null means every source. */
export const testRetrievalInputSchema = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1, 'Type a question first')
    .max(RETRIEVAL.maxQueryChars, `Use at most ${RETRIEVAL.maxQueryChars} characters.`),
  sourceId: typeIdString('ks').nullable(),
});
export type TestRetrievalInput = z.input<typeof testRetrievalInputSchema>;

/** Badge tone of a score (agents-pages §6: green above 0.7, amber above 0.5, grey otherwise). */
export function retrievalScoreTone(score: number): 'success' | 'warning' | 'neutral' {
  if (score > 0.7) return 'success';
  if (score > 0.5) return 'warning';
  return 'neutral';
}

/** Copy (agents-pages §6, D-122). British English, sentence case, no em dashes. */
export const RETRIEVAL_COPY = {
  title: 'Test retrieval',
  description: 'See exactly which chunks an agent would get',
  queryLabel: 'Question',
  defaultQuery: 'Can I check in early?',
  scopeLabel: 'Search in',
  allSources: 'All sources in workspace',
  retrieve: 'Retrieve',
  emptyQuery: 'Type a question first',
  results: (n: number) => `Top ${n} ${n === 1 ? 'chunk' : 'chunks'} by relevance`,
  none: 'No indexed chunks in this scope.',
  keywordOnly:
    'Matched by words only: the provider that embedded these chunks is not connected. Re-index or reconnect it to compare meaning too.',
  keywordIndex:
    'Matched by words only: these sources were indexed with no embedding model. Connect OpenAI, Azure OpenAI, Google Gemini or Mistral, then re-index, to compare meaning too.',
  unavailable: 'The embedding provider did not answer in time. Try again in a moment.',
  sourceGone: 'This knowledge source no longer exists.',
  searchThisSource: 'Search this source',
  scoreLabel: (score: string) => `Relevance ${score}`,
} as const;
