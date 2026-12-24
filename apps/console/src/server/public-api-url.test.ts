import { describe, expect, it } from 'vitest';
import { publicApiUrl } from './public-api-url';

describe('publicApiUrl', () => {
  it('prefers WEIR_PUBLIC_API_URL without a trailing slash', () => {
    expect(
      publicApiUrl({ WEIR_PUBLIC_API_URL: 'https://api.example.com/', WEIR_DOMAIN: 'x.io' }),
    ).toBe('https://api.example.com');
  });

  it('derives the api host from WEIR_DOMAIN in production', () => {
    expect(publicApiUrl({ WEIR_DOMAIN: 'staging.example.com' })).toBe(
      'https://api.staging.example.com',
    );
  });

  it('falls back to the proxied api, then the local default, ignoring junk', () => {
    expect(publicApiUrl({ WEIR_API_URL: 'http://127.0.0.1:3101' })).toBe('http://127.0.0.1:3101');
    expect(publicApiUrl({ WEIR_PUBLIC_API_URL: 'javascript:alert(1)' })).toBe(
      'http://127.0.0.1:3001',
    );
  });
});
