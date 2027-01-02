import { describe, expect, it } from 'vitest';
import { CAPABILITY_MAX_TTL_MS, type CapabilityClaims, createCapabilityKeys } from './capability';

const SECRET = 'test-capability-secret-0123456789abcdef';
const NOW = Date.parse('2026-12-05T10:00:00.000Z');

const claims: CapabilityClaims = {
  orgId: 'org_1',
  workspaceId: 'ws_1',
  runId: 'run_1',
  nodeId: 'n3',
  attempt: 2,
  idempotencyKey: 'run_1:n3:1',
  connectionIds: ['con_pms'],
  simulate: false,
  expiresAt: NOW + 20_000,
};

describe('capability tokens (SPEC §7.5, D-108)', () => {
  const keys = createCapabilityKeys(SECRET);

  it('round-trips the claims bound to run, node and attempt', () => {
    const token = keys.mint(claims);
    expect(token).toMatch(/^cap1\.[\w-]+\.[\w-]+$/);
    expect(keys.verify(token, NOW)).toEqual({ ok: true, claims });
  });

  it('refuses a token signed with another secret', () => {
    const other = createCapabilityKeys(`${SECRET}-other`).mint(claims);
    expect(keys.verify(other, NOW)).toEqual({ ok: false, reason: 'signature' });
  });

  it('refuses widened claims (connections or attempt edited after minting)', () => {
    const [prefix, , mac] = keys.mint(claims).split('.');
    const widened = Buffer.from(
      JSON.stringify({
        org: 'org_1',
        ws: 'ws_1',
        run: 'run_1',
        node: 'n3',
        att: 2,
        con: ['con_pms', 'con_bank'],
        exp: claims.expiresAt,
      }),
    ).toString('base64url');
    expect(keys.verify(`${prefix}.${widened}.${mac}`, NOW)).toEqual({
      ok: false,
      reason: 'signature',
    });
  });

  it('refuses expired tokens and lifetimes longer than the maximum', () => {
    const token = keys.mint(claims);
    expect(keys.verify(token, claims.expiresAt)).toEqual({ ok: false, reason: 'expired' });
    const long = keys.mint({ ...claims, expiresAt: NOW + CAPABILITY_MAX_TTL_MS + 1 });
    expect(keys.verify(long, NOW)).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses malformed tokens', () => {
    for (const token of ['', 'cap1', 'cap1..', 'cap2.a.b', 'Bearer x', 'cap1.%%%.abc']) {
      expect(keys.verify(token, NOW).ok).toBe(false);
    }
  });

  it("refuses a token without the step's key, as an older engine signed it (ADR 0007)", () => {
    const old = keys.mint({ ...claims, idempotencyKey: undefined as unknown as string });
    expect(keys.verify(old, NOW)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('needs a secret of at least 32 characters', () => {
    expect(() => createCapabilityKeys('short')).toThrow(/at least 32/);
  });

  it('carries whether the calls of a test run are simulated (ADR 0009)', () => {
    const token = keys.mint({ ...claims, simulate: true });
    expect(keys.verify(token, NOW)).toEqual({ ok: true, claims: { ...claims, simulate: true } });
  });
});
