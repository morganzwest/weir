import { describe, expect, it } from 'vitest';
import {
  API_KEY_PATTERN,
  API_KEY_PREFIX_LENGTH,
  API_KEY_PREFIX_PATTERN,
  API_KEY_SCOPE_LABELS,
  API_KEY_SCOPES,
  apiKeyExpiresAt,
  apiKeyPrefix,
  createApiKeySchema,
  isApiKeyScope,
} from './api-key';

describe('API key scopes (FR-110, D-39)', () => {
  it('has the five SPEC scopes plus runs:write and the flow scopes, each with a label', () => {
    expect(API_KEY_SCOPES).toEqual([
      'events:write',
      'contracts:call',
      'runs:read',
      'runs:write',
      'approvals:write',
      'ledger:read',
      'flows:read',
      'flows:write',
      'flows:publish',
    ]);
    expect(API_KEY_SCOPE_LABELS['runs:write']).toBe('Retry and cancel runs');
    expect(Object.keys(API_KEY_SCOPE_LABELS)).toEqual([...API_KEY_SCOPES]);
  });

  it('recognises scopes', () => {
    expect(isApiKeyScope('events:write')).toBe(true);
    expect(isApiKeyScope('events:read')).toBe(false);
    expect(isApiKeyScope(7)).toBe(false);
  });
});

describe('API key format (SEC-04, D-86)', () => {
  const key = `cdt_${'0123456789abcdefghjkmnpqrstvwxyz01234567'}`;

  it('accepts cdt_ plus 40 lower-case Crockford base32 characters', () => {
    expect(key).toHaveLength(44);
    expect(API_KEY_PATTERN.test(key)).toBe(true);
    for (const bad of [
      key.toUpperCase(),
      `${key}0`,
      key.slice(0, -1),
      key.replace('cdt_', 'cdt-'),
      `${key.slice(0, -1)}i`,
      `${key.slice(0, -1)}u`,
    ]) {
      expect(API_KEY_PATTERN.test(bad), bad).toBe(false);
    }
  });

  it('takes the first 12 characters as the prefix', () => {
    expect(apiKeyPrefix(key)).toBe('cdt_01234567');
    expect(API_KEY_PREFIX_LENGTH).toBe(12);
    expect(API_KEY_PREFIX_PATTERN.test(apiKeyPrefix(key))).toBe(true);
  });
});

describe('createApiKeySchema', () => {
  it('trims the name, orders and de-duplicates scopes, and defaults expiry to 90 days', () => {
    expect(
      createApiKeySchema.parse({
        name: '  PMS integration ',
        scopes: ['ledger:read', 'events:write', 'ledger:read'],
      }),
    ).toEqual({
      name: 'PMS integration',
      scopes: ['events:write', 'ledger:read'],
      expiresInDays: 90,
      contractNames: null,
    });
  });

  it('takes an optional contract allow-list only with contracts:call (D-41)', () => {
    expect(
      createApiKeySchema.parse({
        name: 'PMS relay',
        scopes: ['contracts:call'],
        contractNames: ['guest.checkin.early_request', 'b.call', 'b.call'],
      }).contractNames,
    ).toEqual(['b.call', 'guest.checkin.early_request']);
    const issues = (input: unknown) =>
      createApiKeySchema.safeParse(input).error?.issues.map((i) => i.message) ?? [];
    expect(issues({ name: 'Relay', scopes: ['events:write'], contractNames: ['a.b'] })).toEqual([
      'Only keys with the contracts:call scope can be limited to contracts.',
    ]);
    expect(issues({ name: 'Relay', scopes: ['contracts:call'], contractNames: [] })).toEqual([
      'Choose at least one contract, or allow all active contracts.',
    ]);
  });

  it('accepts 30, 90, 365 days or never (null)', () => {
    for (const expiresInDays of [30, 90, 365, null]) {
      const parsed = createApiKeySchema.parse({
        name: 'Key',
        scopes: ['events:write'],
        expiresInDays,
      });
      expect(parsed.expiresInDays).toBe(expiresInDays);
    }
  });

  it('uses the prototype copy for its errors', () => {
    const issues = (input: unknown) =>
      createApiKeySchema.safeParse(input).error?.issues.map((i) => i.message) ?? [];
    expect(issues({ name: 'ab', scopes: ['events:write'] })).toEqual([
      'Name the key so you know where it is used.',
    ]);
    expect(issues({ name: 'Widget', scopes: [] })).toEqual(['Choose at least one scope.']);
    expect(issues({ name: 'Widget', scopes: ['admin'] })).toHaveLength(1);
    expect(issues({ name: 'Widget', scopes: ['events:write'], expiresInDays: 7 })).toHaveLength(1);
    expect(issues({ name: 'x'.repeat(101), scopes: ['events:write'] })).toEqual([
      'Use at most 100 characters.',
    ]);
    expect(issues({ name: 'Widget', scopes: ['events:write'], extra: true })).toHaveLength(1);
  });
});

describe('apiKeyExpiresAt', () => {
  const now = new Date('2026-12-05T10:00:00.000Z');

  it('adds whole days to the creation time, or gives null for never', () => {
    expect(apiKeyExpiresAt(now, 30)).toBe('2027-01-04T10:00:00.000Z');
    expect(apiKeyExpiresAt(now, 365)).toBe('2027-12-05T10:00:00.000Z');
    expect(apiKeyExpiresAt(now, null)).toBeNull();
  });
});
