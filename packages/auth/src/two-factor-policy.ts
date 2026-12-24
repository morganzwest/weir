// The organisation "Require two-factor" rules (FR-10, FR-11, D-36, D-37, D-160). Pure, so the
// console's tenant guard, the profile page and Settings share one reading of them.
//
// - A session satisfies required two-factor when the person has an authenticator app (every
//   password sign-in then went through the code screen or a device they trusted after one), or when
//   the session itself came from a passkey (user verification required) or SSO (the IdP's MFA).
// - A password session without an authenticator does not, even when the person has a passkey
//   (D-37: password sign-in always needs TOTP when the organisation requires two-factor).
// - A member is compliant when they can always meet the rule: an authenticator app or a passkey.

/** How the current session was created (`sessions.auth_method`). Null for sessions from before. */
export type SignInMethod = 'password' | 'passkey' | 'sso';

export const SIGN_IN_METHODS: readonly SignInMethod[] = ['password', 'passkey', 'sso'];

export function parseSignInMethod(value: unknown): SignInMethod | null {
  return typeof value === 'string' && (SIGN_IN_METHODS as readonly string[]).includes(value)
    ? (value as SignInMethod)
    : null;
}

/**
 * The sign-in method of a session Better Auth creates on `path`: a passkey ceremony, an SSO
 * callback (T7.3), or anything else (email and password, the code screen after it, a reset).
 */
export function signInMethodForPath(path: string | undefined | null): SignInMethod {
  if (path === '/passkey/verify-authentication') return 'passkey';
  if (path?.startsWith('/sso/')) return 'sso';
  return 'password';
}

export interface SessionFactors {
  /** `users.two_factor_enabled`: an authenticator app is set up and verified. */
  totpEnabled: boolean;
  signInMethod: SignInMethod | null;
}

/** True when this session meets an organisation's "Require two-factor" rule. */
export function sessionSatisfiesTwoFactor(factors: SessionFactors): boolean {
  if (factors.totpEnabled) return true;
  return factors.signInMethod === 'passkey' || factors.signInMethod === 'sso';
}

export type TwoFactorGate = 'allow' | 'setup';

/** What the console does with a session in an organisation: let it in, or send it to set-up. */
export function twoFactorGate(input: SessionFactors & { requireMfa: boolean }): TwoFactorGate {
  if (!input.requireMfa) return 'allow';
  return sessionSatisfiesTwoFactor(input) ? 'allow' : 'setup';
}

/** A member's second factors, as admins see them (Settings > Members "2FA", D-160). */
export type MemberTwoFactor = 'authenticator' | 'passkey' | 'both' | 'off';

export function memberTwoFactor(input: {
  totpEnabled: boolean;
  passkeys: number;
}): MemberTwoFactor {
  const passkey = input.passkeys > 0;
  if (input.totpEnabled && passkey) return 'both';
  if (input.totpEnabled) return 'authenticator';
  if (passkey) return 'passkey';
  return 'off';
}

/** A member who can always meet the rule. Non-compliant members are listed for admins. */
export function isTwoFactorCompliant(status: MemberTwoFactor): boolean {
  return status !== 'off';
}

/**
 * Whether the person may turn their authenticator app off. Not while any organisation they belong
 * to requires two-factor: their next password sign-in would send them straight back to set-up.
 */
export function canTurnOffAuthenticator(input: { requiredByAnyOrganisation: boolean }): boolean {
  return !input.requiredByAnyOrganisation;
}
