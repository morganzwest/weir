// TOTP two-factor helpers (FR-10, D-36, D-137): the recovery code format, input normalisation and
// the manual setup key. Pure; the Better Auth two-factor plugin is configured in auth.ts.

import { randomInt } from 'node:crypto';

/** D-36: ten single-use recovery codes. */
export const RECOVERY_CODE_COUNT = 10;
/** D-36: "Trust this device for 30 days". */
export const TRUST_DEVICE_SECONDS = 30 * 24 * 60 * 60;
/** Time to finish the code screen after the password was accepted. */
export const TWO_FACTOR_CHALLENGE_SECONDS = 10 * 60;
/** TOTP issuer shown in authenticator apps. */
export const TOTP_ISSUER = 'Weir';

// Lower-case letters and digits without look-alikes (0/o, 1/l/i), so a code read aloud or copied
// by hand survives.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const RECOVERY_CODE = /^[a-z0-9]{5}-[a-z0-9]{5}$/;

/** D-36: `xxxxx-xxxxx` codes from a CSPRNG. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>();
  while (codes.size < count) {
    let raw = '';
    for (let i = 0; i < 10; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
    codes.add(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return [...codes];
}

/**
 * A typed recovery code in the stored form: trimmed, lower case, inner spaces dropped and the
 * hyphen added when the ten characters were typed without it. Anything else comes back as typed
 * (normalised), so it simply does not match.
 */
export function normaliseRecoveryCode(input: string): string {
  const compact = input.trim().toLowerCase().replace(/\s+/g, '');
  if (RECOVERY_CODE.test(compact)) return compact;
  if (/^[a-z0-9]{10}$/.test(compact)) return `${compact.slice(0, 5)}-${compact.slice(5)}`;
  return compact;
}

/** A 6-digit authenticator code with spaces removed, or null. */
export function normaliseTotpCode(input: string): string | null {
  const digits = input.replace(/\s+/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

/** The base32 secret of an `otpauth://` URI, or null. */
export function totpSecretFromUri(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'otpauth:') return null;
    const secret = url.searchParams.get('secret');
    return secret && /^[A-Z2-7]+=*$/i.test(secret) ? secret.toUpperCase() : null;
  } catch {
    return null;
  }
}

/** D-36: the manual key in groups of four. */
export function groupSetupKey(secret: string): string {
  return (
    secret
      .replace(/=+$/, '')
      .match(/.{1,4}/g)
      ?.join(' ') ?? ''
  );
}
