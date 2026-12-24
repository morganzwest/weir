import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

const SANDBOX_SECRET = 'sandbox-secret-for-tests-0123456789abcdef';
const base = { DATABASE_URL: 'postgres://weir_app@db/weir', SANDBOX_SECRET };

describe('engine config', () => {
  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({ SANDBOX_SECRET })).toThrow('DATABASE_URL is required');
  });

  it('requires a sandbox secret of at least 32 characters (SPEC §7.5)', () => {
    expect(() => loadConfig({ DATABASE_URL: base.DATABASE_URL })).toThrow(
      'SANDBOX_SECRET is required',
    );
    expect(() => loadConfig({ ...base, SANDBOX_SECRET: 'short' })).toThrow('at least 32');
  });

  it('applies defaults', () => {
    const config = loadConfig(base);
    expect(config).toEqual({
      databaseUrl: 'postgres://weir_app@db/weir',
      healthHost: '127.0.0.1',
      healthPort: 3002,
      shutdownTimeoutMs: 30_000,
      runConcurrency: 8,
      shadowConcurrency: 2,
      sandboxUrl: 'http://127.0.0.1:8080',
      sandboxSecret: SANDBOX_SECRET,
      callbackHost: '127.0.0.1',
      callbackPort: 3003,
      callbackUrl: 'http://127.0.0.1:3003/v1/capability/fetch',
      capabilitySecret: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // A random key per process when unset outside production.
    expect(loadConfig(base).capabilitySecret).not.toBe(config.capabilitySecret);
  });

  it('reads the run concurrency and refuses nonsense', () => {
    expect(loadConfig({ ...base, ENGINE_RUN_CONCURRENCY: '3' }).runConcurrency).toBe(3);
    expect(() => loadConfig({ ...base, ENGINE_RUN_CONCURRENCY: '0' })).toThrow();
  });

  it('reads the Shadow concurrency, 2 by default (D-325)', () => {
    expect(loadConfig(base).shadowConcurrency).toBe(2);
    expect(loadConfig({ ...base, ENGINE_SHADOW_CONCURRENCY: '6' }).shadowConcurrency).toBe(6);
    expect(() => loadConfig({ ...base, ENGINE_SHADOW_CONCURRENCY: '0' })).toThrow();
  });

  it('reads the sandbox and callback settings (D-108)', () => {
    const config = loadConfig({
      ...base,
      SANDBOX_URL: 'http://sandbox:8080',
      ENGINE_CALLBACK_HOST: '0.0.0.0',
      ENGINE_CALLBACK_URL: 'http://engine:3003/v1/capability/fetch',
      ENGINE_CAPABILITY_SECRET: 'capability-secret-for-tests-0123456789',
    });
    expect(config).toMatchObject({
      sandboxUrl: 'http://sandbox:8080',
      callbackHost: '0.0.0.0',
      callbackUrl: 'http://engine:3003/v1/capability/fetch',
      capabilitySecret: 'capability-secret-for-tests-0123456789',
    });
    expect(loadConfig({ ...base, ENGINE_CALLBACK_HOST: '0.0.0.0' }).callbackUrl).toBe(
      'http://127.0.0.1:3003/v1/capability/fetch',
    );
    expect(() => loadConfig({ ...base, ENGINE_CAPABILITY_SECRET: 'short' })).toThrow('at least 32');
  });

  it('needs a shared capability secret in production, where replicas verify each other', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(
      'ENGINE_CAPABILITY_SECRET is required in production',
    );
  });

  it('builds a valid default callback URL for any listen address (IPv4, IPv6, names)', () => {
    const url = (host: string) => loadConfig({ ...base, ENGINE_CALLBACK_HOST: host }).callbackUrl;
    expect(url('::')).toBe('http://127.0.0.1:3003/v1/capability/fetch');
    expect(url('::1')).toBe('http://[::1]:3003/v1/capability/fetch');
    expect(url('[::1]')).toBe('http://[::1]:3003/v1/capability/fetch');
    expect(url('fd00::5')).toBe('http://[fd00::5]:3003/v1/capability/fetch');
    expect(url('10.0.0.7')).toBe('http://10.0.0.7:3003/v1/capability/fetch');
    expect(url('engine')).toBe('http://engine:3003/v1/capability/fetch');
    expect(loadConfig({ ...base, ENGINE_CALLBACK_PORT: '80' }).callbackUrl).toBe(
      'http://127.0.0.1:80/v1/capability/fetch',
    );
    // The listen address keeps what the operator wrote.
    expect(loadConfig({ ...base, ENGINE_CALLBACK_HOST: '::' }).callbackHost).toBe('::');
  });

  it('refuses a callback host that cannot form a URL', () => {
    expect(() => loadConfig({ ...base, ENGINE_CALLBACK_HOST: 'bad host/x' })).toThrow(
      'ENGINE_CALLBACK_HOST',
    );
  });
});
