import { describe, expect, it } from 'vitest';
import { DEFAULT_POLICY, policySchema } from './policy';

describe('workspace policy (FR-100, D-05)', () => {
  it('has the D-05 defaults, and they are valid', () => {
    expect(policySchema.parse(DEFAULT_POLICY)).toEqual({
      loopDetect: true,
      maxHops: 8,
      maxAgents: 4,
      runTokenBudget: 60000,
      rateLimit: 600,
      sourceRateLimit: 300,
      idemWindowMin: 60,
      approvalTier: 'high',
      redactPii: true,
      piiFields: ['name', 'guestName', 'email', 'phone'],
      piiDetect: false,
      retention: { ledgerYears: 6, payloadDays: 400, transcriptDays: 90 },
      legalHold: false,
    });
  });

  it('cannot be changed at runtime', () => {
    expect(Object.isFrozen(DEFAULT_POLICY)).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY.piiFields)).toBe(true);
    expect(Object.isFrozen(DEFAULT_POLICY.retention)).toBe(true);
  });

  it.each([
    ['maxHops', 1, 'Max hops must be 2 to 50'],
    ['maxHops', 51, 'Max hops must be 2 to 50'],
    ['maxAgents', 0, 'Max agents must be 1 to 20'],
    ['maxAgents', 21, 'Max agents must be 1 to 20'],
    ['runTokenBudget', 999, 'Token budget must be 1000 to 10000000'],
    ['rateLimit', 0, 'Rate limit must be 1 to 6000'],
    ['rateLimit', 6001, 'Rate limit must be 1 to 6000'],
    ['sourceRateLimit', 0, 'Rate limit per source must be 1 to 6000'],
    ['sourceRateLimit', 6001, 'Rate limit per source must be 1 to 6000'],
    ['idemWindowMin', 0, 'Idempotency window must be 1 to 1440'],
    ['idemWindowMin', 1441, 'Idempotency window must be 1 to 1440'],
    ['maxHops', 2.5, 'Max hops must be a whole number'],
  ] as const)('refuses %s = %s', (field, value, message) => {
    const result = policySchema.safeParse({ ...DEFAULT_POLICY, [field]: value });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(message);
  });

  it('accepts the range bounds', () => {
    for (const patch of [
      { maxHops: 2 },
      { maxHops: 50 },
      { maxAgents: 1 },
      { maxAgents: 20 },
      { rateLimit: 1 },
      { rateLimit: 6000 },
      { sourceRateLimit: 1 },
      { sourceRateLimit: 6000 },
      { idemWindowMin: 1 },
      { idemWindowMin: 1440 },
    ]) {
      expect(policySchema.safeParse({ ...DEFAULT_POLICY, ...patch }).success).toBe(true);
    }
  });

  it('checks retention choices and unknown keys', () => {
    const retention = { ...DEFAULT_POLICY.retention, ledgerYears: 5 };
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, retention }).success).toBe(false);
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, approvalTier: 'none' }).success).toBe(false);
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, extra: true }).success).toBe(false);
  });

  it('keeps the free-text personal data detector off by default (D-268)', () => {
    expect(DEFAULT_POLICY.piiDetect).toBe(false);
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, piiDetect: true }).success).toBe(true);
    expect(policySchema.safeParse({ ...DEFAULT_POLICY, piiDetect: 'yes' }).success).toBe(false);
  });
});
