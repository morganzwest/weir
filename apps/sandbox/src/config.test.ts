import { describe, expect, it } from 'vitest';
import { loadConfig } from './config';

const SANDBOX_SECRET = 'a'.repeat(32);

describe('sandbox config', () => {
  it('listens on 8080 by default (SPEC §7.2) and runs two executions at once (D-100)', () => {
    expect(loadConfig({ SANDBOX_SECRET })).toEqual({
      host: '127.0.0.1',
      port: 8080,
      secret: SANDBOX_SECRET,
      concurrency: 2,
    });
  });

  it('rejects an invalid port', () => {
    expect(() => loadConfig({ SANDBOX_SECRET, SANDBOX_PORT: 'eighty' })).toThrow();
  });

  it('requires a shared secret of at least 32 characters (SPEC §7.5)', () => {
    expect(() => loadConfig({})).toThrow(/SANDBOX_SECRET/);
    expect(() => loadConfig({ SANDBOX_SECRET: 'short' })).toThrow(/at least 32/);
  });

  it('bounds the concurrency', () => {
    expect(loadConfig({ SANDBOX_SECRET, SANDBOX_CONCURRENCY: '4' }).concurrency).toBe(4);
    expect(() => loadConfig({ SANDBOX_SECRET, SANDBOX_CONCURRENCY: '0' })).toThrow();
  });
});
