import { describe, expect, it } from 'vitest';
import { buildCsp, createNonce } from './csp';

const directive = (policy: string, name: string) =>
  policy
    .split('; ')
    .find((part) => part === name || part.startsWith(`${name} `))
    ?.split(' ')
    .slice(1);

describe('buildCsp (SEC-07, D-175)', () => {
  const prod = buildCsp({ nonce: 'abc123==', dev: false, upgradeInsecureRequests: true });

  it('allows only nonced scripts and what they load, without eval in production', () => {
    expect(directive(prod, 'script-src')).toEqual([
      "'self'",
      "'nonce-abc123=='",
      "'strict-dynamic'",
    ]);
    expect(directive(prod, 'script-src-attr')).toEqual(["'none'"]);
    expect(prod).not.toContain('unsafe-eval');
  });

  it('forbids framing, plugins, base rewriting and foreign form targets', () => {
    expect(directive(prod, 'frame-ancestors')).toEqual(["'none'"]);
    expect(directive(prod, 'object-src')).toEqual(["'none'"]);
    expect(directive(prod, 'base-uri')).toEqual(["'none'"]);
    expect(directive(prod, 'form-action')).toEqual(["'self'"]);
    expect(directive(prod, 'connect-src')).toEqual(["'self'"]);
    expect(directive(prod, 'upgrade-insecure-requests')).toEqual([]);
  });

  it('adds eval and the HMR socket only in development, and no upgrade on plain HTTP', () => {
    const dev = buildCsp({ nonce: 'n', dev: true, upgradeInsecureRequests: false });
    expect(directive(dev, 'script-src')).toContain("'unsafe-eval'");
    expect(directive(dev, 'connect-src')).toEqual(["'self'", 'ws:', 'wss:']);
    expect(directive(dev, 'upgrade-insecure-requests')).toBeUndefined();
  });
});

describe('createNonce', () => {
  it('makes a fresh 128-bit base64 nonce each time', () => {
    const nonces = new Set(Array.from({ length: 50 }, createNonce));
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });
});
