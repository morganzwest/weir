import { describe, expect, it } from 'vitest';
import {
  generateRecoveryCodes,
  groupSetupKey,
  normaliseRecoveryCode,
  normaliseTotpCode,
  RECOVERY_CODE_COUNT,
  totpSecretFromUri,
} from './two-factor';

describe('two-factor helpers (D-36, D-137)', () => {
  it('makes ten distinct xxxxx-xxxxx recovery codes without look-alike characters', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) expect(code).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/);
  });

  it('normalises typed recovery codes to the stored form', () => {
    expect(normaliseRecoveryCode(' ABCDE-FGHJK ')).toBe('abcde-fghjk');
    expect(normaliseRecoveryCode('abcdefghjk')).toBe('abcde-fghjk');
    expect(normaliseRecoveryCode('abcde fghjk')).toBe('abcde-fghjk');
    expect(normaliseRecoveryCode('nope')).toBe('nope');
  });

  it('accepts only six digits as an authenticator code', () => {
    expect(normaliseTotpCode('123 456')).toBe('123456');
    expect(normaliseTotpCode('12345')).toBeNull();
    expect(normaliseTotpCode('12345a')).toBeNull();
  });

  it('reads the secret of an otpauth URI and groups it in fours', () => {
    const uri = 'otpauth://totp/Weir:a%40b.example?secret=JBSWY3DPEHPK3PXP&issuer=Weir';
    expect(totpSecretFromUri(uri)).toBe('JBSWY3DPEHPK3PXP');
    expect(totpSecretFromUri('https://example.com/?secret=JBSWY3DP')).toBeNull();
    expect(totpSecretFromUri('not a uri')).toBeNull();
    expect(groupSetupKey('JBSWY3DPEHPK3PXP')).toBe('JBSW Y3DP EHPK 3PXP');
  });
});
