// Better Auth configuration and authorisation (BUILD_PLAN T1.1). The pure role matrix is also
// exported on its own as `@weir/auth/authz` (D-45).
export const packageName = '@weir/auth';

export {
  type Auth,
  type AuthConfig,
  type AuthLogger,
  createAuth,
  DISABLED_PATHS,
  type Identity,
  postgresThrottleStore,
  RESET_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  scrubLogMessage,
  TOO_MANY_EMAILS,
  VERIFICATION_TTL_SECONDS,
} from './auth';
export {
  type AuthzContext,
  ac,
  authorize,
  can,
  FORBIDDEN_DETAIL,
  PERMISSIONS,
  type Permission,
  permissionsOf,
  roleCan,
  roles,
  statements,
} from './authz';
export { type BreachCheckOptions, breachCount, isPasswordBreached } from './breached-password';
export {
  approvalAlertEmail,
  createSmtpSender,
  type EmailMessage,
  existingAccountEmail,
  invitationEmail,
  passwordChangedEmail,
  resetPasswordEmail,
  type SendEmail,
  type SmtpConfig,
  verificationEmail,
} from './email';
export { unsignCookieValue } from './signed-cookie';
export { passwordSignInBlocked, SSO_SESSION_PATH, samlRequestCache, ssoPlugin } from './sso';
export {
  AUTH_LIMITS,
  clientIp,
  createMemoryThrottleStore,
  createThrottle,
  type Limit,
  type LimitName,
  type Throttle,
  type ThrottleStore,
  throttleKey,
} from './throttle';
export {
  generateRecoveryCodes,
  groupSetupKey,
  normaliseRecoveryCode,
  normaliseTotpCode,
  RECOVERY_CODE_COUNT,
  TOTP_ISSUER,
  TRUST_DEVICE_SECONDS,
  totpSecretFromUri,
} from './two-factor';
export {
  canTurnOffAuthenticator,
  isTwoFactorCompliant,
  type MemberTwoFactor,
  memberTwoFactor,
  parseSignInMethod,
  type SessionFactors,
  SIGN_IN_METHODS,
  type SignInMethod,
  sessionSatisfiesTwoFactor,
  signInMethodForPath,
  type TwoFactorGate,
  twoFactorGate,
} from './two-factor-policy';
