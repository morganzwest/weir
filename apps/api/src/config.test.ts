import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

describe('api config', () => {
  it('applies defaults', () => {
    expect(loadConfig({})).toEqual({
      host: '127.0.0.1',
      port: 3001,
      shutdownTimeoutMs: 10_000,
      sessionAuth: null,
      streams: { total: 10_000, perPrincipal: 25 },
      publicUrl: 'http://127.0.0.1:3001',
      version: '1.0.0',
      consoleUrl: null,
      hubspotClientSecret: null,
    });
  });

  it('reads the HubSpot app client secret (D-313)', () => {
    expect(loadConfig({ WEIR_HUBSPOT_CLIENT_SECRET: ' s3cret ' }).hubspotClientSecret).toBe(
      's3cret',
    );
    expect(loadConfig({ WEIR_HUBSPOT_CLIENT_SECRET: '' }).hubspotClientSecret).toBeNull();
  });

  it('derives the console origin of the MCP OAuth consent screen (D-263)', () => {
    expect(loadConfig({ WEIR_DOMAIN: 'weir.morganwest.me' }).consoleUrl).toBe(
      'https://app.weir.morganwest.me',
    );
    expect(
      loadConfig({ BETTER_AUTH_URL: 'http://127.0.0.1:3000/', WEIR_DOMAIN: 'weir.morganwest.me' })
        .consoleUrl,
    ).toBe('http://127.0.0.1:3000');
    expect(
      loadConfig({
        WEIR_CONSOLE_URL: 'https://console.example.com',
        BETTER_AUTH_URL: 'http://127.0.0.1:3000',
      }).consoleUrl,
    ).toBe('https://console.example.com');
  });

  it('derives the public API URL for the OpenAPI document (D-161)', () => {
    expect(loadConfig({ WEIR_DOMAIN: 'weir.morganwest.me' }).publicUrl).toBe(
      'https://api.weir.morganwest.me',
    );
    expect(
      loadConfig({ WEIR_PUBLIC_API_URL: 'https://api.example.com/', WEIR_DOMAIN: 'x.io' })
        .publicUrl,
    ).toBe('https://api.example.com');
  });

  it('never advertises a wildcard bind address as the public URL (D-185)', () => {
    expect(loadConfig({ API_HOST: '0.0.0.0', API_PORT: '3001' }).publicUrl).toBe(
      'http://127.0.0.1:3001',
    );
    expect(loadConfig({ API_HOST: '::', API_PORT: '3005' }).publicUrl).toBe(
      'http://127.0.0.1:3005',
    );
  });

  it('reads overrides from the environment', () => {
    expect(loadConfig({ API_PORT: '4000', API_SHUTDOWN_TIMEOUT_S: '3' })).toMatchObject({
      port: 4000,
      shutdownTimeoutMs: 3_000,
    });
  });

  it('enables session cookies on the live stream only with both Better Auth settings', () => {
    const secret = 'x'.repeat(32);
    expect(loadConfig({ BETTER_AUTH_URL: 'http://127.0.0.1:3000' }).sessionAuth).toBeNull();
    expect(
      loadConfig({ BETTER_AUTH_URL: 'http://127.0.0.1:3000', BETTER_AUTH_SECRET: secret })
        .sessionAuth,
    ).toEqual({ baseUrl: 'http://127.0.0.1:3000', secret });
    expect(() => loadConfig({ BETTER_AUTH_SECRET: 'short' })).toThrow();
  });
});
