import { describe, expect, it } from 'vitest';
import { base32Decode, totpCode } from './totp';

describe('totpCode (RFC 6238)', () => {
  // RFC 6238 Appendix B, SHA-1 seed "12345678901234567890" (base32 below), last 6 digits.
  const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

  it('decodes base32', () => {
    expect(base32Decode(SEED).toString('ascii')).toBe('12345678901234567890');
  });

  it.each([
    [59, '287082'],
    [1_111_111_109, '081804'],
    [1_234_567_890, '005924'],
    [2_000_000_000, '279037'],
  ])('matches the RFC vector at %i s', (seconds, code) => {
    expect(totpCode(SEED, seconds * 1000)).toBe(code);
  });
});
