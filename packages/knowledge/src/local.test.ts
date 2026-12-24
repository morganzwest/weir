import { chooseEmbeddingModel, parseEmbeddingModelKey } from '@weir/schemas';
import { describe, expect, it, vi } from 'vitest';
import {
  builtInEmbeddingsUrl,
  LOCAL_EMBEDDING_BATCH,
  LocalEmbeddingError,
  localEmbed,
  localEmbedder,
  localQueryVector,
} from './local';

const vector = (seed: number) => Array.from({ length: 384 }, (_, i) => (seed + i) / 1000);

function answering(make: (inputs: string[]) => unknown, status = 200) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const { inputs } = JSON.parse(String(init?.body)) as { inputs: string[] };
    return new Response(JSON.stringify(make(inputs)), { status });
  });
}

const signal = () => new AbortController().signal;

describe('builtInEmbeddingsUrl (D-318)', () => {
  it('reads WEIR_EMBEDDINGS_URL without a trailing slash, null when unset or blank', () => {
    expect(builtInEmbeddingsUrl({ WEIR_EMBEDDINGS_URL: 'http://embeddings:80/' })).toBe(
      'http://embeddings:80',
    );
    expect(builtInEmbeddingsUrl({})).toBeNull();
    expect(builtInEmbeddingsUrl({ WEIR_EMBEDDINGS_URL: '  ' })).toBeNull();
  });
});

describe('localEmbed', () => {
  it('prefixes each input with its e5 role and asks for normalised, truncated vectors', async () => {
    const fetchImpl = answering((inputs) => inputs.map((_, i) => vector(i)));
    await localEmbed('http://e', ['wifi down', 'hob'], 'query', signal(), fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe('http://e/embed');
    expect(JSON.parse(String(init?.body))).toEqual({
      inputs: ['query: wifi down', 'query: hob'],
      normalize: true,
      truncate: true,
    });
  });

  it('sends at most one batch per request and keeps the order', async () => {
    const fetchImpl = answering((inputs) => inputs.map((t) => vector(Number(t.split(' ')[1]))));
    const inputs = Array.from({ length: LOCAL_EMBEDDING_BATCH + 3 }, (_, i) => String(i));
    const vectors = await localEmbed('http://e', inputs, 'passage', signal(), fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(vectors).toHaveLength(inputs.length);
    expect(vectors[LOCAL_EMBEDDING_BATCH]?.[0]).toBe(LOCAL_EMBEDDING_BATCH / 1000);
  });

  it('refuses vectors of the wrong size or count, and a failed answer, without the body', async () => {
    await expect(
      localEmbed(
        'http://e',
        ['a'],
        'query',
        signal(),
        answering(() => [[1, 2, 3]]),
      ),
    ).rejects.toThrow(LocalEmbeddingError);
    await expect(
      localEmbed(
        'http://e',
        ['a', 'b'],
        'query',
        signal(),
        answering(() => [vector(1)]),
      ),
    ).rejects.toThrow(LocalEmbeddingError);
    const failed = localEmbed(
      'http://e',
      ['guest name'],
      'query',
      signal(),
      answering((inputs) => ({ error: inputs[0] }), 500),
    );
    await expect(failed).rejects.toThrow('answered 500');
    await expect(failed).rejects.not.toThrow('guest name');
  });

  it('marks an unreachable container as retryable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const error = await localEmbed('http://e', ['a'], 'passage', signal(), fetchImpl).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LocalEmbeddingError);
    expect((error as LocalEmbeddingError).retryable).toBe(true);
  });
});

describe('localEmbedder', () => {
  it('records chunks as local/multilingual-e5-small, embeds passages, costs nothing', async () => {
    const fetchImpl = answering((inputs) => inputs.map((_, i) => vector(i)));
    const embedder = localEmbedder('http://e', fetchImpl);
    expect(embedder.modelKey).toBe('local/multilingual-e5-small');
    expect(embedder.dimensions).toBe(384);
    const result = await embedder.embed(['12345678'], signal());
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)).inputs).toEqual([
      'passage: 12345678',
    ]);
    expect(result).toMatchObject({ tokens: 2, costMicroPence: 0 });
  });
});

describe('localQueryVector', () => {
  it('falls back to null (word matching) when unconfigured or unreachable', async () => {
    expect(await localQueryVector(null, 'q', signal())).toBeNull();
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await localQueryVector('http://e', 'q', signal(), down)).toBeNull();
    const up = answering(() => [vector(7)]);
    expect(await localQueryVector('http://e', 'q', signal(), up)).toHaveLength(384);
  });
});

describe('the built-in model in the automatic choice', () => {
  it('comes first when configured, and is skipped when not', () => {
    expect(chooseEmbeddingModel(null, new Set(['local', 'openai']))).toEqual({
      provider: 'local',
      model: 'multilingual-e5-small',
      dimensions: 384,
      automatic: true,
    });
    expect(chooseEmbeddingModel(null, new Set(['openai']))?.provider).toBe('openai');
    expect(
      chooseEmbeddingModel({ provider: 'local', model: 'multilingual-e5-small' }, new Set()),
    ).toBeNull();
  });

  it('parses local model keys', () => {
    expect(parseEmbeddingModelKey('local/multilingual-e5-small')).toEqual({
      provider: 'local',
      model: 'multilingual-e5-small',
    });
    expect(parseEmbeddingModelKey('anthropic/x')).toBeNull();
    expect(parseEmbeddingModelKey('/x')).toBeNull();
  });
});
