import { describe, expect, it } from 'vitest';
import {
  connectProviderSchema,
  PROVIDER_COPY,
  parseAzureEndpoint,
  providerFallbackSchema,
  providerKeyHint,
  providerSecretPurpose,
} from './provider';

const KEY = 'sk-ant-api03-abcdefghijklmnop-4f2c';

describe('connectProviderSchema (FR-121)', () => {
  it('accepts a key, trims pasted whitespace and defaults the routing', () => {
    expect(connectProviderSchema.parse({ provider: 'anthropic', apiKey: `  ${KEY}\n` })).toEqual({
      provider: 'anthropic',
      apiKey: KEY,
      routing: 'eu',
    });
  });

  it('refuses short keys and keys with spaces without echoing them', () => {
    const short = connectProviderSchema.safeParse({ provider: 'openai', apiKey: 'sk-123' });
    expect(short.success).toBe(false);
    expect(short.error?.issues[0]?.message).toBe(PROVIDER_COPY.keyTooShort);
    const spaced = connectProviderSchema.safeParse({
      provider: 'openai',
      apiKey: 'sk-proj abc def ghi jkl',
    });
    expect(spaced.error?.issues[0]?.message).toBe(PROVIDER_COPY.keyFormat);
    expect(JSON.stringify(spaced.error?.issues)).not.toContain('sk-proj');
  });

  it('takes an Azure endpoint only for Azure OpenAI and only on Azure hosts', () => {
    expect(
      connectProviderSchema.parse({
        provider: 'azure',
        apiKey: KEY,
        endpoint: 'https://Contoso-AI.openai.azure.com/',
      }),
    ).toMatchObject({ endpoint: 'https://contoso-ai.openai.azure.com' });
    expect(
      connectProviderSchema.safeParse({
        provider: 'openai',
        apiKey: KEY,
        endpoint: 'https://contoso.openai.azure.com',
      }).success,
    ).toBe(false);
    for (const bad of [
      'http://contoso.openai.azure.com',
      'https://contoso.openai.azure.com.evil.example',
      'https://169.254.169.254',
      'https://contoso.openai.azure.com/openai/deployments',
      'https://user@contoso.openai.azure.com',
      'https://contoso.openai.azure.com:8443',
    ]) {
      expect(parseAzureEndpoint(bad)).toBeNull();
    }
    expect(parseAzureEndpoint('https://eu-res.cognitiveservices.azure.com')).toBe(
      'https://eu-res.cognitiveservices.azure.com',
    );
  });
});

describe('providerFallbackSchema (FR-48, D-21)', () => {
  it('accepts no fallback or a model the provider offers', () => {
    expect(providerFallbackSchema.parse({ provider: null, model: null })).toEqual({
      provider: null,
      model: null,
    });
    expect(providerFallbackSchema.parse({ provider: 'openai', model: 'gpt-5-mini' }).model).toBe(
      'gpt-5-mini',
    );
  });

  it('refuses half a pair and models of another provider', () => {
    expect(providerFallbackSchema.safeParse({ provider: 'openai', model: null }).success).toBe(
      false,
    );
    expect(
      providerFallbackSchema.safeParse({ provider: 'openai', model: 'claude-opus-5-5' }).success,
    ).toBe(false);
  });
});

describe('key hint and secret purpose', () => {
  it('shows the first 6 and last 4 characters only', () => {
    expect(providerKeyHint(KEY)).toBe('sk-ant…4f2c');
    expect(providerKeyHint('short')).toBe('…');
    expect(providerSecretPurpose('mistral')).toBe('provider:mistral');
  });
});
