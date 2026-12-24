// Embeddings through the provider adapters (SPEC §7.4, FR-51, D-118, D-121). Batches inputs,
// checks the shape of what comes back and zero-pads vectors to `knowledge_chunks.embedding`'s
// 1,536 dimensions, which leaves cosine distances unchanged.

import type { ModelAdapter } from '@weir/providers';
import {
  EMBEDDING_BATCH_SIZE,
  type EmbeddingChoice,
  embeddingModelKey,
  KNOWLEDGE_VECTOR_DIMENSIONS,
} from '@weir/schemas';

/** An embedding model ready to call. */
export interface Embedder {
  /** `provider/model`, as chunks record it. */
  readonly modelKey: string;
  readonly dimensions: number;
  embed(
    inputs: string[],
    signal: AbortSignal,
  ): Promise<{ vectors: number[][]; tokens: number; costMicroPence: number | null }>;
}

/** The provider answered with vectors of the wrong number or shape. Not retryable. */
export class EmbeddingShapeError extends Error {
  override readonly name = 'EmbeddingShapeError';
}

/** An embedder over a T3.4 adapter for the organisation's embedding model. */
export function adapterEmbedder(adapter: ModelAdapter, choice: EmbeddingChoice): Embedder {
  const embed = adapter.embed?.bind(adapter);
  if (!embed) throw new EmbeddingShapeError(`${adapter.provider} has no embeddings.`);
  return {
    modelKey: embeddingModelKey(choice.provider, choice.model),
    dimensions: choice.dimensions,
    async embed(inputs, signal) {
      const result = await embed({
        model: choice.model,
        input: inputs,
        // Mistral's size is fixed; the others are asked for the catalogue size.
        ...(choice.provider === 'mistral' ? {} : { dimensions: choice.dimensions }),
        signal,
      });
      return {
        vectors: result.vectors,
        tokens: result.usage.in,
        costMicroPence: result.costMicroPence,
      };
    },
  };
}

/** `vector` zero-padded to 1,536 dimensions. */
export function padVector(vector: readonly number[]): number[] {
  if (vector.length > KNOWLEDGE_VECTOR_DIMENSIONS) {
    throw new EmbeddingShapeError('The embedding has more dimensions than the index holds.');
  }
  const padded = new Array<number>(KNOWLEDGE_VECTOR_DIMENSIONS).fill(0);
  for (let i = 0; i < vector.length; i++) padded[i] = vector[i] ?? 0;
  return padded;
}

export interface EmbedAllResult {
  vectors: number[][];
  tokens: number;
  /** Null when any batch was unpriced. */
  costMicroPence: number | null;
}

/**
 * Embeds every input in batches of EMBEDDING_BATCH_SIZE, in order, padded. `onBatch` receives
 * the share done (0 to 1) after each batch. Provider errors propagate as they are (the job's
 * retries own them); a wrong answer shape throws EmbeddingShapeError.
 */
export async function embedAll(
  embedder: Embedder,
  inputs: readonly string[],
  options: { signal: AbortSignal; onBatch?: (done: number) => Promise<void> },
): Promise<EmbedAllResult> {
  const vectors: number[][] = [];
  let tokens = 0;
  let cost: number | null = 0;
  for (let start = 0; start < inputs.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = inputs.slice(start, start + EMBEDDING_BATCH_SIZE);
    const result = await embedder.embed(batch, options.signal);
    if (result.vectors.length !== batch.length) {
      throw new EmbeddingShapeError('The provider returned a different number of embeddings.');
    }
    for (const vector of result.vectors) {
      if (vector.length !== embedder.dimensions || !vector.every(Number.isFinite)) {
        throw new EmbeddingShapeError('The provider returned an embedding of the wrong shape.');
      }
      vectors.push(padVector(vector));
    }
    tokens += result.tokens;
    cost = cost === null || result.costMicroPence === null ? null : cost + result.costMicroPence;
    await options.onBatch?.(Math.min(1, (start + batch.length) / inputs.length));
  }
  return { vectors, tokens, costMicroPence: cost };
}
