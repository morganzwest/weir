// The key test call (FR-121, D-117) against hand-built recorded fixtures of each provider's
// list-models endpoint (fixtures/key-test.json): the request each provider documents, and how
// success and error answers map to ProviderError kinds without carrying provider text or the key.

import { PROVIDER_IDS, type ProviderId } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { ModelProviderError } from './errors';
import { fakeModelAdapters, keyTestersFromEnv } from './fake';
import fixtures from './fixtures/key-test.json' with { type: 'json' };
import { httpKeyTesters, testProviderKey } from './key-test';

const KEY = 'sk-fixture-key-0123456789abcdef';

interface Recorded {
  status: number;
  body: unknown;
}

function recorded(response: Recorded) {
  const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: String(init?.method),
      headers: { ...(init?.headers as Record<string, string>) },
    });
    return new Response(JSON.stringify(response.body), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fakeFetch, seen };
}

const fixtureOf = (provider: ProviderId) => fixtures[provider];
const options = (provider: ProviderId) =>
  provider === 'azure' ? { endpoint: fixtures.azure.endpoint } : {};

async function failureOf(promise: Promise<unknown>): Promise<ModelProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ModelProviderError);
  return error as ModelProviderError;
}

describe('provider key test call (recorded fixtures)', () => {
  it.each(PROVIDER_IDS)(
    '%s: sends the documented list-models request with the key in a header',
    async (provider) => {
      const fixture = fixtureOf(provider);
      const { fakeFetch, seen } = recorded(fixture.ok);
      await testProviderKey(provider, KEY, { ...options(provider), fetch: fakeFetch });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe(fixture.request.method);
      expect(seen[0]?.url).toBe(fixture.request.url);
      expect(seen[0]?.url).not.toContain(KEY);
      for (const [name, value] of Object.entries(fixture.request.headers)) {
        expect(seen[0]?.headers[name]).toBe(value.replace('$KEY', KEY));
      }
    },
  );

  it.each(PROVIDER_IDS)(
    '%s: a refused key is an auth error that names neither key nor provider text',
    async (provider) => {
      const { fakeFetch } = recorded(fixtureOf(provider).unauthorised);
      const error = await failureOf(
        testProviderKey(provider, KEY, { ...options(provider), fetch: fakeFetch }),
      );
      expect(error.kind).toBe('auth');
      expect(error.retryable).toBe(false);
      expect(error.detail).toBe('The provider refused this key. Check it and try again.');
      expect(JSON.stringify(error)).not.toContain(KEY);
      expect(error.detail).not.toContain('sk-proj');
    },
  );

  it('maps rate limits, overload, outages and other bad requests', async () => {
    const cases: [ProviderId, Recorded, string][] = [
      ['openai', fixtures.openai.rateLimited, 'rate_limit'],
      ['anthropic', fixtures.anthropic.overloaded, 'overloaded'],
      ['azure', fixtures.azure.unavailable, 'overloaded'],
      ['google', fixtures.google.badRequest, 'invalid_request'],
    ];
    for (const [provider, response, kind] of cases) {
      const { fakeFetch } = recorded(response);
      const error = await failureOf(
        testProviderKey(provider, KEY, { ...options(provider), fetch: fakeFetch }),
      );
      expect(error.kind).toBe(kind);
    }
    const rate = await failureOf(
      testProviderKey('openai', KEY, { fetch: recorded(fixtures.openai.rateLimited).fakeFetch }),
    );
    expect(rate.detail).toBe(
      'OpenAI did not answer the test call (rate limited). Try again in a moment.',
    );
  });

  it('treats network failures and timeouts as retryable', async () => {
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    expect((await failureOf(testProviderKey('mistral', KEY, { fetch: down }))).kind).toBe(
      'overloaded',
    );
    const slow = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      })) as typeof fetch;
    const timedOut = await failureOf(
      testProviderKey('mistral', KEY, { fetch: slow, timeoutMs: 20 }),
    );
    expect([timedOut.kind, timedOut.retryable]).toEqual(['timeout', true]);
  });

  it('refuses an Azure test without a valid Azure endpoint before any request', async () => {
    const { fakeFetch, seen } = recorded(fixtures.azure.ok);
    for (const endpoint of [undefined, 'https://169.254.169.254', 'https://evil.example']) {
      const error = await failureOf(
        testProviderKey('azure', KEY, { fetch: fakeFetch, ...(endpoint ? { endpoint } : {}) }),
      );
      expect(error.kind).toBe('invalid_request');
    }
    expect(seen).toHaveLength(0);
  });

  it('builds one tester per provider', async () => {
    const { fakeFetch, seen } = recorded(fixtures.anthropic.ok);
    await httpKeyTesters({ fetch: fakeFetch }).anthropic.testKey(KEY);
    expect(seen[0]?.url).toBe(fixtures.anthropic.request.url);
  });
});

describe('fake adapters (D-117)', () => {
  it('accept, refuse and fail keys by marker and record calls without keys', async () => {
    const calls: never[] = [];
    const adapters = fakeModelAdapters({ calls });
    await adapters.anthropic.testKey('sk-ant-fake-valid-0000');
    expect((await failureOf(adapters.openai.testKey('sk-invalid-000000'))).kind).toBe('auth');
    expect((await failureOf(adapters.google.testKey('AIza-unavailable-00'))).kind).toBe(
      'overloaded',
    );
    expect(JSON.stringify(calls)).not.toContain('sk-ant-fake');
    expect(calls).toHaveLength(3);
  });

  it('are selected by WEIR_MODEL_PROVIDERS=fake and refused in production', async () => {
    await keyTestersFromEnv({ WEIR_MODEL_PROVIDERS: 'fake' }).mistral.testKey('fake-key-000000');
    expect(() =>
      keyTestersFromEnv({ WEIR_MODEL_PROVIDERS: 'fake', NODE_ENV: 'production' }),
    ).toThrow('not allowed in production');
    expect(() => keyTestersFromEnv({ WEIR_MODEL_PROVIDERS: 'mock' })).toThrow();
    expect(keyTestersFromEnv({})).toHaveProperty('azure');
  });
});

// One live smoke test per provider, skipped by default: WEIR_LIVE_<PROVIDER>=1 plus the key in
// WEIR_LIVE_<PROVIDER>_KEY (Azure also WEIR_LIVE_AZURE_ENDPOINT).
describe.each(PROVIDER_IDS)('%s key test (live)', (provider) => {
  const name = provider.toUpperCase();
  const key = process.env[`WEIR_LIVE_${name}_KEY`];
  const enabled = process.env[`WEIR_LIVE_${name}`] === '1' && Boolean(key);
  it.skipIf(!enabled)('accepts the real key', async () => {
    const endpoint = process.env.WEIR_LIVE_AZURE_ENDPOINT;
    await testProviderKey(provider, String(key), endpoint ? { endpoint } : {});
  });
});
