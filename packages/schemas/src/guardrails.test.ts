import { describe, expect, it } from 'vitest';
import {
  budgetSummary,
  changedPolicyKeys,
  GUARDRAILS_COPY,
  type PolicySettings,
  parsePiiFields,
  policyDiff,
  policySettingsSchema,
  setAgentBudgetSchema,
  turnsLoopDetectionOff,
  updatePoliciesSchema,
} from './guardrails';
import { DEFAULT_POLICY } from './policy';

const { retention: _r, legalHold: _l, ...defaults } = DEFAULT_POLICY;
const base: PolicySettings = { ...defaults, piiFields: [...DEFAULT_POLICY.piiFields] };

describe('policy settings', () => {
  it('accepts the defaults and refuses retention fields', () => {
    expect(policySettingsSchema.parse(base)).toEqual(base);
    expect(policySettingsSchema.safeParse({ ...base, legalHold: true }).success).toBe(false);
  });

  it.each([
    ['maxHops', 1, 'Max hops must be 2 to 50'],
    ['maxHops', 51, 'Max hops must be 2 to 50'],
    ['maxAgents', 0, 'Max agents must be 1 to 20'],
    ['runTokenBudget', 999, 'Token budget must be 1000 to 10000000'],
    ['idemWindowMin', 1441, 'Idempotency window must be 1 to 1440'],
    ['sourceRateLimit', 0, 'Rate limit per source must be 1 to 6000'],
  ] as const)('refuses %s = %s', (key, value, message) => {
    const result = policySettingsSchema.safeParse({ ...base, [key]: value });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toBe(message);
  });

  it('save input is strict', () => {
    expect(
      updatePoliciesSchema.safeParse({ expectedUpdatedAt: 'x', settings: base, extra: 1 }).success,
    ).toBe(false);
  });
});

describe('diff', () => {
  it('lists changed keys in form order with before and after', () => {
    const after = { ...base, maxHops: 3, loopDetect: false, piiFields: ['email'] };
    expect(changedPolicyKeys(base, after)).toEqual(['loopDetect', 'maxHops', 'piiFields']);
    expect(policyDiff(base, after)).toEqual({
      keys: ['loopDetect', 'maxHops', 'piiFields'],
      before: { loopDetect: true, maxHops: 8, piiFields: base.piiFields },
      after: { loopDetect: false, maxHops: 3, piiFields: ['email'] },
    });
    expect(changedPolicyKeys(base, { ...base })).toEqual([]);
  });

  it('records the free-text detector switch with before and after (D-268)', () => {
    const after = { ...base, piiDetect: true };
    expect(policyDiff(base, after)).toEqual({
      keys: ['piiDetect'],
      before: { piiDetect: false },
      after: { piiDetect: true },
    });
  });

  it('knows when loop detection is turned off', () => {
    expect(turnsLoopDetectionOff(base, { ...base, loopDetect: false })).toBe(true);
    expect(turnsLoopDetectionOff({ ...base, loopDetect: false }, base)).toBe(false);
  });
});

describe('helpers', () => {
  it('parses the PII field list', () => {
    expect(parsePiiFields(' guestName, email,,email , phone ')).toEqual([
      'guestName',
      'email',
      'phone',
    ]);
    expect(parsePiiFields('')).toEqual([]);
  });

  it('budget input and summary', () => {
    expect(setAgentBudgetSchema.safeParse({ dailyBudgetPence: 99 }).error?.issues[0]?.message).toBe(
      'Budget must be at least £1.',
    );
    expect(budgetSummary('Guest Experience', 4000, 5000)).toBe(
      'Guest Experience daily budget £40.00 → £50.00',
    );
  });

  it('copy', () => {
    expect(GUARDRAILS_COPY.savedDetail(1)).toBe('1 setting changed. Enforced from the next event.');
    expect(GUARDRAILS_COPY.savedDetail(3)).toBe(
      '3 settings changed. Enforced from the next event.',
    );
  });
});
