import { describe, expect, it } from 'vitest';
import {
  canTurnOffAuthenticator,
  isTwoFactorCompliant,
  memberTwoFactor,
  parseSignInMethod,
  sessionSatisfiesTwoFactor,
  signInMethodForPath,
  twoFactorGate,
} from './two-factor-policy';

describe('twoFactorGate (FR-10, D-36, D-37)', () => {
  it('lets every session in when the organisation does not require two-factor', () => {
    expect(twoFactorGate({ requireMfa: false, totpEnabled: false, signInMethod: 'password' })).toBe(
      'allow',
    );
    expect(twoFactorGate({ requireMfa: false, totpEnabled: false, signInMethod: null })).toBe(
      'allow',
    );
  });

  it('sends a password session without an authenticator to set-up', () => {
    expect(twoFactorGate({ requireMfa: true, totpEnabled: false, signInMethod: 'password' })).toBe(
      'setup',
    );
  });

  it('treats a session of unknown origin like a password session', () => {
    expect(twoFactorGate({ requireMfa: true, totpEnabled: false, signInMethod: null })).toBe(
      'setup',
    );
  });

  it('lets a person with an authenticator in, whatever the sign-in method', () => {
    for (const signInMethod of ['password', 'passkey', 'sso', null] as const) {
      expect(twoFactorGate({ requireMfa: true, totpEnabled: true, signInMethod })).toBe('allow');
    }
  });

  it('lets passkey and SSO sessions in without an authenticator (D-37)', () => {
    expect(twoFactorGate({ requireMfa: true, totpEnabled: false, signInMethod: 'passkey' })).toBe(
      'allow',
    );
    expect(twoFactorGate({ requireMfa: true, totpEnabled: false, signInMethod: 'sso' })).toBe(
      'allow',
    );
  });

  it('sessionSatisfiesTwoFactor matches the gate', () => {
    expect(sessionSatisfiesTwoFactor({ totpEnabled: false, signInMethod: 'password' })).toBe(false);
    expect(sessionSatisfiesTwoFactor({ totpEnabled: false, signInMethod: 'passkey' })).toBe(true);
  });
});

describe('memberTwoFactor and compliance (D-160)', () => {
  it('names the factors a member has', () => {
    expect(memberTwoFactor({ totpEnabled: true, passkeys: 0 })).toBe('authenticator');
    expect(memberTwoFactor({ totpEnabled: false, passkeys: 2 })).toBe('passkey');
    expect(memberTwoFactor({ totpEnabled: true, passkeys: 1 })).toBe('both');
    expect(memberTwoFactor({ totpEnabled: false, passkeys: 0 })).toBe('off');
  });

  it('only a member with no second factor is non-compliant', () => {
    expect(isTwoFactorCompliant('off')).toBe(false);
    expect(isTwoFactorCompliant('authenticator')).toBe(true);
    expect(isTwoFactorCompliant('passkey')).toBe(true);
    expect(isTwoFactorCompliant('both')).toBe(true);
  });
});

describe('canTurnOffAuthenticator', () => {
  it('refuses while any organisation requires two-factor', () => {
    expect(canTurnOffAuthenticator({ requiredByAnyOrganisation: true })).toBe(false);
    expect(canTurnOffAuthenticator({ requiredByAnyOrganisation: false })).toBe(true);
  });
});

describe('parseSignInMethod', () => {
  it('accepts the known methods only', () => {
    expect(parseSignInMethod('passkey')).toBe('passkey');
    expect(parseSignInMethod('magic')).toBeNull();
    expect(parseSignInMethod(undefined)).toBeNull();
  });
});

describe('signInMethodForPath', () => {
  it('marks passkey and SSO sessions; everything else is a password session', () => {
    expect(signInMethodForPath('/passkey/verify-authentication')).toBe('passkey');
    expect(signInMethodForPath('/sso/saml2/callback/nqg')).toBe('sso');
    expect(signInMethodForPath('/sign-in/email')).toBe('password');
    expect(signInMethodForPath('/two-factor/verify-totp')).toBe('password');
    expect(signInMethodForPath(undefined)).toBe('password');
  });
});
