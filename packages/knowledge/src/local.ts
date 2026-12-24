// D-318: Weir's built-in embedding model. intfloat/multilingual-e5-small runs in the internal
// `embeddings` container (Hugging Face Text Embeddings Inference, CPU), so organisations need no
// provider key and chunk text never leaves Weir's servers. Free: tokens are estimated, cost is 0.
//
// e5 models expect a role prefix: `passage: ` for what is indexed, `query: ` for what is asked.
// Vectors come back normalised, so cosine distance is unchanged by zero-padding.

import {
  BUILT_IN_EMBEDDING_PROVIDER,
  EMBEDDING_MODELS,
  type EmbeddingChoice,
  embeddingModelKey,
} from '@weir/schemas';
import type { Embedder } from './embed';
import { estimateTokens } from './tokens';

/** Inputs per request; the container is started with `--max-client-batch-size 32`. */
export const LOCAL_EMBEDDING_BATCH = 32;

/** The built-in model as an embedding choice. */
export const LOCAL_EMBEDDING_CHOICE: EmbeddingChoice = {
  provider: BUILT_IN_EMBEDDING_PROVIDER,
  model: EMBEDDING_MODELS.local[0]?.model ?? 'multilingual-e5-small',
  dimensions: EMBEDDING_MODELS.local[0]?.dimensions ?? 384,
  automatic: true,
};

/** The embeddings container's URL, or null when the built-in model is not configured. */
export function builtInEmbeddingsUrl(env: Record<string, string | undefined> = process.env) {
  const url = env.WEIR_EMBEDDINGS_URL?.trim();
  return url ? url.replace(/\/+$/, '') : null;
}

/** The container answered badly or could not be reached. Retryable. */
export class LocalEmbeddingError extends Error {
  override readonly name = 'LocalEmbeddingError';
  readonly retryable = true;
}

export type LocalEmbeddingRole = 'query' | 'passage';

type Fetch = typeof fetch;

/** Embeds `inputs` with the built-in model, `LOCAL_EMBEDDING_BATCH` at a time. */
export async function localEmbed(
  url: string,
  inputs: readonly string[],
  role: LocalEmbeddingRole,
  signal: AbortSignal,
  fetchImpl: Fetch = fetch,
): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let i = 0; i < inputs.length; i += LOCAL_EMBEDDING_BATCH) {
    const batch = inputs.slice(i, i + LOCAL_EMBEDDING_BATCH).map((text) => `${role}: ${text}`);
    let response: Response;
    try {
      response = await fetchImpl(`${url}/embed`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ inputs: batch, normalize: true, truncate: true }),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new LocalEmbeddingError('The built-in embedding model could not be reached.');
    }
    // Never include the response body: it can echo the input text.
    if (!response.ok) {
      throw new LocalEmbeddingError(`The built-in embedding model answered ${response.status}.`);
    }
    const body: unknown = await response.json();
    if (
      !Array.isArray(body) ||
      body.length !== batch.length ||
      !body.every(
        (v) =>
          Array.isArray(v) &&
          v.length === LOCAL_EMBEDDING_CHOICE.dimensions &&
          v.every((n) => typeof n === 'number' && Number.isFinite(n)),
      )
    ) {
      throw new LocalEmbeddingError('The built-in embedding model answered in the wrong shape.');
    }
    vectors.push(...(body as number[][]));
  }
  return vectors;
}

/** An indexing embedder over the built-in model. */
export function localEmbedder(url: string, fetchImpl: Fetch = fetch): Embedder {
  return {
    modelKey: embeddingModelKey(LOCAL_EMBEDDING_CHOICE.provider, LOCAL_EMBEDDING_CHOICE.model),
    dimensions: LOCAL_EMBEDDING_CHOICE.dimensions,
    async embed(inputs, signal) {
      const vectors = await localEmbed(url, inputs, 'passage', signal, fetchImpl);
      const tokens = inputs.reduce((sum, text) => sum + estimateTokens(text), 0);
      return { vectors, tokens, costMicroPence: 0 };
    },
  };
}

/**
 * The query vector for retrieval with the built-in model, or null when the container cannot
 * answer: retrieval then falls back to words for those chunks rather than failing the turn.
 */
export async function localQueryVector(
  url: string | null,
  text: string,
  signal: AbortSignal,
  fetchImpl: Fetch = fetch,
): Promise<number[] | null> {
  if (!url) return null;
  try {
    const [vector] = await localEmbed(url, [text], 'query', signal, fetchImpl);
    return vector ?? null;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}
