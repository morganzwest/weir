import type { OrgId } from '@weir/db';
import { type FakeAdapterCall, fakeEmbedding, fakeModelAdapter } from '@weir/providers';
import type { ProviderId } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { engineQueryEmbedder, parseEmbeddingModelKey } from './knowledge-retrieval';
import type { ProviderKeyResolver } from './provider-keys';

const ORG = 'org_01h455vb4pex5vsknk084sn02q' as OrgId;
const signal = new AbortController().signal;

function keysFor(connected: ProviderId[]): ProviderKeyResolver & { asked: ProviderId[] } {
  const asked: ProviderId[] = [];
  return {
    asked,
    async resolve(_orgId, provider) {
      asked.push(provider);
      return connected.includes(provider)
        ? { provider, apiKey: `sk-${provider}`, routing: 'default', endpoint: null }
        : null;
    },
  };
}

function adapters() {
  const calls: FakeAdapterCall[] = [];
  const keys: string[] = [];
  return {
    calls,
    keys,
    factory: (provider: ProviderId, options: { apiKey: string }) => {
      keys.push(options.apiKey);
      return fakeModelAdapter(provider, { calls, embeddingDimensions: 1024 });
    },
  };
}

describe('parseEmbeddingModelKey', () => {
  it('splits provider/model for embedding providers only', () => {
    expect(parseEmbeddingModelKey('openai/text-embedding-3-small')).toEqual({
      provider: 'openai',
      model: 'text-embedding-3-small',
    });
    expect(parseEmbeddingModelKey('anthropic/claude')).toBeNull();
    expect(parseEmbeddingModelKey('openai/')).toBeNull();
    expect(parseEmbeddingModelKey('nonsense')).toBeNull();
  });
});

describe('engineQueryEmbedder (D-122)', () => {
  it("embeds the query with the chunks' own provider, model and dimensions", async () => {
    const keys = keysFor(['openai', 'mistral']);
    const a = adapters();
    const embedder = engineQueryEmbedder({ keys, adapters: a.factory, fakeProviders: false }, ORG);
    const vector = await embedder.embed({
      modelKey: 'openai/text-embedding-3-small',
      dimensions: 1536,
      text: 'Can I check in early?',
      signal,
    });
    expect(vector).toEqual(fakeEmbedding('Can I check in early?', 1536));
    const mistral = await embedder.embed({
      modelKey: 'mistral/mistral-embed',
      dimensions: 1024,
      text: 'early',
      signal,
    });
    expect(mistral).toHaveLength(1024);
    expect(keys.asked).toEqual(['openai', 'mistral']);
    expect(a.keys).toEqual(['sk-openai', 'sk-mistral']);
    expect(a.calls).toEqual([
      { kind: 'embed', provider: 'openai', model: 'text-embedding-3-small', inputs: 1 },
      { kind: 'embed', provider: 'mistral', model: 'mistral-embed', inputs: 1 },
    ]);
  });

  it('returns null when the provider is not connected, unless fakes are on', async () => {
    const off = engineQueryEmbedder(
      { keys: keysFor([]), adapters: adapters().factory, fakeProviders: false },
      ORG,
    );
    const input = {
      modelKey: 'google/gemini-embedding-001',
      dimensions: 1536,
      text: 'parking',
      signal,
    };
    expect(await off.embed(input)).toBeNull();
    const a = adapters();
    const fake = engineQueryEmbedder(
      { keys: keysFor([]), adapters: a.factory, fakeProviders: true },
      ORG,
    );
    expect(await fake.embed(input)).toEqual(fakeEmbedding('parking', 1536));
    expect(a.keys).toEqual(['fake']);
  });

  it('returns null for unknown models and for answers of the wrong size', async () => {
    const embedder = engineQueryEmbedder(
      { keys: keysFor(['openai']), adapters: adapters().factory, fakeProviders: false },
      ORG,
    );
    expect(
      await embedder.embed({ modelKey: 'anthropic/x', dimensions: 8, text: 'x', signal }),
    ).toBeNull();
    // The chunks were made at 1,536 but the provider answers 512: not comparable.
    expect(
      await embedder.embed({
        modelKey: 'mistral/mistral-embed',
        dimensions: 512,
        text: 'x',
        signal,
      }),
    ).toBeNull();
  });
});
