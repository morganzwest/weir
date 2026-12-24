import { describe, expect, it } from 'vitest';
import { createSecretCheck } from './auth';

const secret = 's3cret-0123456789-0123456789-abcdef';
const check = createSecretCheck(secret);

describe('sandbox shared secret check', () => {
  it('accepts the secret as a bearer token, scheme case-insensitive', () => {
    expect(check(`Bearer ${secret}`)).toBe(true);
    expect(check(`bearer ${secret}`)).toBe(true);
  });

  it('refuses a missing, malformed or wrong secret', () => {
    expect(check(undefined)).toBe(false);
    expect(check('')).toBe(false);
    expect(check(secret)).toBe(false);
    expect(check(`Basic ${secret}`)).toBe(false);
    expect(check(`Bearer ${secret}x`)).toBe(false);
    expect(check(`Bearer ${secret.slice(0, -1)}`)).toBe(false);
    expect(check(`Bearer ${secret} extra`)).toBe(false);
  });

  it('refuses an empty bearer even when the secret is compared as a digest', () => {
    expect(check('Bearer ')).toBe(false);
    expect(createSecretCheck('')('Bearer ')).toBe(false);
  });
});
