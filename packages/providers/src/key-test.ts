// The test call before a provider key is saved (FR-121, D-117): list the provider's models with
// the key. It costs no tokens, needs no model name, and proves the key is accepted. Plain HTTPS to
// each provider's documented endpoint; every adapter's `testKey` runs it over its transport (D-118).
//
//   anthropic  GET https://api.anthropic.com/v1/models            x-api-key, anthropic-version
//   openai     GET https://api.openai.com/v1/models               Authorization: Bearer
//   google     GET https://generativelanguage.googleapis.com/v1beta/models   x-goog-api-key
//   mistral    GET https://api.mistral.ai/v1/models               Authorization: Bearer
//   azure      GET {endpoint}/openai/models?api-version=2024-10-21           api-key
//
// The key travels only in a header, never in a URL (URLs end up in logs and traces).

import { type ProviderId, parseAzureEndpoint } from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { KeyTestOptions, ProviderKeyTesters } from './adapter';
import { kindForStatus, ModelProviderError } from './errors';

export const ANTHROPIC_VERSION = '2023-06-01';
export const AZURE_API_VERSION = '2024-10-21';
const DEFAULT_TIMEOUT_MS = 15_000;

interface KeyTestRequest {
  url: string;
  headers: Record<string, string>;
}

/** The documented model-list request for each provider. */
export function keyTestRequest(
  provider: ProviderId,
  apiKey: string,
  options: KeyTestOptions = {},
): KeyTestRequest {
  switch (provider) {
    case 'anthropic':
      return {
        url: 'https://api.anthropic.com/v1/models?limit=1',
        headers: { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      };
    case 'openai':
      return {
        url: 'https://api.openai.com/v1/models',
        headers: { authorization: `Bearer ${apiKey}` },
      };
    case 'google':
      return {
        url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        headers: { 'x-goog-api-key': apiKey },
      };
    case 'mistral':
      return {
        url: 'https://api.mistral.ai/v1/models',
        headers: { authorization: `Bearer ${apiKey}` },
      };
    case 'azure': {
      const endpoint = options.endpoint ? parseAzureEndpoint(options.endpoint) : null;
      if (!endpoint) throw new ModelProviderError('azure', 'invalid_request');
      return {
        url: `${endpoint}/openai/models?api-version=${AZURE_API_VERSION}`,
        headers: { 'api-key': apiKey },
      };
    }
  }
}

/** Google answers an unknown key with 400 INVALID_ARGUMENT, reason API_KEY_INVALID. */
async function isGoogleKeyInvalid(response: Response): Promise<boolean> {
  try {
    const text = await response.text();
    return text.includes('API_KEY_INVALID');
  } catch {
    return false;
  }
}

export interface HttpKeyTesterOptions {
  /** For tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Runs the model-list request for `provider` and maps the answer (D-117). */
export async function testProviderKey(
  provider: ProviderId,
  apiKey: string,
  options: KeyTestOptions & HttpKeyTesterOptions = {},
): Promise<void> {
  const request = keyTestRequest(provider, apiKey, options);
  const send = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  await span('provider.test_key', { 'weir.provider': provider }, async (s) => {
    let response: Response;
    try {
      response = await send(request.url, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'Weir', ...request.headers },
        signal,
        redirect: 'error',
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new ModelProviderError(provider, timedOut ? 'timeout' : 'overloaded', {
        cause: error instanceof Error ? { name: error.name } : undefined,
      });
    }
    s.setAttribute('http.response.status_code', response.status);
    if (response.ok) {
      await response.body?.cancel();
      return;
    }
    let kind = kindForStatus(response.status);
    if (provider === 'google' && response.status === 400) {
      // Reads (and so releases) the body.
      if (await isGoogleKeyInvalid(response)) kind = 'auth';
    } else {
      await response.body?.cancel();
    }
    throw new ModelProviderError(provider, kind, { status: response.status });
  });
}

/** The real test calls, one per provider. */
export function httpKeyTesters(options: HttpKeyTesterOptions = {}): ProviderKeyTesters {
  const tester = (provider: ProviderId) => ({
    testKey: (apiKey: string, test: KeyTestOptions = {}) =>
      testProviderKey(provider, apiKey, { ...options, ...test }),
  });
  return {
    anthropic: tester('anthropic'),
    openai: tester('openai'),
    google: tester('google'),
    mistral: tester('mistral'),
    azure: tester('azure'),
  };
}
