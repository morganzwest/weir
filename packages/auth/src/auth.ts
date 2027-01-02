// Better Auth configuration (FR-10, FR-15, FR-16, D-03, D-04, D-81). One factory, wired by
// apps/console (and later apps/api) with environment settings. TOTP two-factor with recovery codes is
// on (D-36, D-137), and passkeys (FR-11, D-37, D-160) through Better Auth's passkey plugin; SSO
// arrives with T7.3.

import { randomBytes } from 'node:crypto';
import { passkey } from '@better-auth/passkey';
import { newId } from '@weir/db';
import {
  authDatabase,
  authSchema,
  hitThrottle,
  peekThrottle,
  releaseThrottle,
  resetThrottle,
} from '@weir/db/auth';
import { AUTH_COPY, passwordIssue } from '@weir/schemas';
import { type BetterAuthPlugin, betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { organization } from 'better-auth/plugins/organization';
import { twoFactor } from 'better-auth/plugins/two-factor';
import { ac, roles } from './authz';
import { isPasswordBreached } from './breached-password';
import {
  passwordChangedEmail,
  resetPasswordEmail,
  type SendEmail,
  verificationEmail,
} from './email';
import { assertSessionAllowed, ssoPlugin } from './sso';
import { clientIp, createThrottle, type Throttle, type ThrottleStore } from './throttle';
import {
  generateRecoveryCodes,
  TOTP_ISSUER,
  TRUST_DEVICE_SECONDS,
  TWO_FACTOR_CHALLENGE_SECONDS,
} from './two-factor';
import { parseSignInMethod, signInMethodForPath } from './two-factor-policy';

/** FR-15: sessions last 12 hours from sign-in, with no sliding renewal. */
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
/** D-03: verification links are valid for 24 hours. */
export const VERIFICATION_TTL_SECONDS = 24 * 60 * 60;
/** FR-16: reset links are valid for 30 minutes and work once. */
export const RESET_TTL_SECONDS = 30 * 60;

/** Copy for limits that D-04 does not cover (D-83). */
export const TOO_MANY_EMAILS = 'Too many emails sent. Try again in an hour.';

/**
 * Better Auth HTTP routes that stay closed (D-81): sign-up goes through the FR-01 transaction in
 * @weir/core, and the organization plugin's routes would query tenant tables outside
 * withTenant(); organisations and members are managed through core services instead (T7.5).
 * `/change-password` and `/update-user` would skip the D-04 password rules, the breached-password
 * check, the sign-in throttle and the "password changed" email, so they stay closed until the
 * profile and security pages build guarded paths (D-94).
 */
export const DISABLED_PATHS = [
  '/sign-up/email',
  '/change-password',
  '/update-user',
  // D-137: TOTP only (no emailed codes), and turning two-factor off or regenerating recovery codes
  // waits for the profile page and the organisation's "require 2FA" policy (T7.2).
  '/two-factor/send-otp',
  '/two-factor/verify-otp',
  '/two-factor/disable',
  '/two-factor/generate-backup-codes',
  // D-160: passkeys are registered, listed, renamed and removed, and passkey sign-in runs, through
  // the console's server actions (auth.api), which add the copy, logging and checks; no HTTP route.
  '/passkey/generate-register-options',
  '/passkey/generate-authenticate-options',
  '/passkey/verify-registration',
  '/passkey/verify-authentication',
  '/passkey/list-user-passkeys',
  '/passkey/delete-passkey',
  '/passkey/update-passkey',
  '/organization/accept-invitation',
  '/organization/add-team-member',
  '/organization/cancel-invitation',
  '/organization/check-slug',
  '/organization/create',
  '/organization/create-role',
  '/organization/create-team',
  '/organization/delete',
  '/organization/delete-role',
  '/organization/get-active-member',
  '/organization/get-active-member-role',
  '/organization/get-full-organization',
  '/organization/get-invitation',
  '/organization/get-organization',
  '/organization/get-role',
  '/organization/has-permission',
  '/organization/invite-member',
  '/organization/leave',
  '/organization/list',
  '/organization/list-invitations',
  '/organization/list-members',
  '/organization/list-roles',
  '/organization/list-team-members',
  '/organization/list-teams',
  '/organization/list-user-invitations',
  '/organization/list-user-teams',
  '/organization/reject-invitation',
  '/organization/remove-member',
  '/organization/remove-team',
  '/organization/remove-team-member',
  '/organization/set-active',
  '/organization/set-active-team',
  '/organization/update',
  '/organization/update-member-role',
  '/organization/update-role',
  '/organization/update-team',
];

export interface AuthLogger {
  debug: (fields: Record<string, unknown>, message: string) => void;
  info: (fields: Record<string, unknown>, message: string) => void;
  warn: (fields: Record<string, unknown>, message: string) => void;
  error: (fields: Record<string, unknown>, message: string) => void;
}

export interface AuthConfig {
  /** Public origin of the console, for example `https://app.example.com` (BETTER_AUTH_URL). */
  baseUrl: string;
  /** At least 32 random characters (BETTER_AUTH_SECRET). Signs cookies and tokens. */
  secret: string;
  /**
   * Null when the install has no SMTP settings: nothing is sent, and `emailConfigured` is false so
   * that the console can say so instead of promising an email.
   */
  sendEmail: SendEmail | null;
  logger: AuthLogger;
  /** HIBP_ENABLED (D-04). Default true. */
  breachCheck?: boolean;
  /** Counter storage. Defaults to Postgres (`auth_throttles`). */
  throttleStore?: ThrottleStore;
  /**
   * WebAuthn relying party (D-160). Defaults to the host and origin of `baseUrl`; set
   * PASSKEY_RP_ID to a parent domain to share passkeys across subdomains.
   */
  passkey?: { rpId?: string | undefined; origins?: string[] | undefined };
  /** WEIR_NEW_ORG_REQUIRE_MFA: "Require two-factor" for organisations created at sign-up. */
  newOrgRequiresMfa?: boolean;
  /** Extra plugins, for example `nextCookies()` from apps/console. Added last. */
  plugins?: BetterAuthPlugin[];
}

/** Read from the start of a run of characters only, so a long message is read once. */
const EMAIL_LIKE = /(?<![^\s@<>"'])[^\s@<>"']+@[^\s@<>"']+/g;

/** Better Auth log lines can contain email addresses; strip them (golden rule 8). */
export function scrubLogMessage(message: string): string {
  return message.replace(EMAIL_LIKE, '[email]');
}

/** Postgres-backed counters (@weir/db/auth). */
export const postgresThrottleStore: ThrottleStore = {
  hit: async (key, windowSeconds) => (await hitThrottle(key, windowSeconds)).count,
  peek: peekThrottle,
  release: releaseThrottle,
  reset: resetThrottle,
};

/** Opaque IDs for rows that never appear in URLs (sessions, accounts, verifications). */
const opaqueId = () => randomBytes(24).toString('base64url');

function generateId({ model }: { model: string }): string {
  switch (model) {
    case 'user':
      return newId('usr');
    case 'organization':
      return newId('org');
    case 'member':
      return newId('mem');
    case 'invitation':
      return newId('inv');
    default:
      return opaqueId();
  }
}

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** Hook matcher for one Better Auth route. */
const onPath =
  (path: string) =>
  (ctx: { path?: string | undefined }): boolean =>
    ctx.path === path;

function requestHeaders(ctx: HookContext): Headers | undefined {
  return ctx.headers ?? ctx.request?.headers;
}

function bodyEmail(ctx: HookContext): string {
  const body = ctx.body as { email?: unknown } | undefined;
  return typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
}

/**
 * Weir's guards around Better Auth routes: sign-in lockout (D-04), reset and verification email
 * limits (D-83), and the D-04 password rules on reset.
 */
function weirGuards(throttle: Throttle, breachCheck: boolean, logger: AuthLogger) {
  return {
    id: 'weir-guards',
    hooks: {
      before: [
        {
          matcher: onPath('/sign-in/email'),
          handler: createAuthMiddleware(async (ctx) => {
            // Reserve the attempt before the password is checked (D-94): one atomic increment
            // per counter, so concurrent requests cannot all slip past a read-only check while
            // the hash is computed. The after hook keeps the reservation for a wrong password
            // and gives it back for any other outcome.
            const ip = clientIp(requestHeaders(ctx));
            const email = bodyEmail(ctx);
            const overEmailIp = await throttle.hit('signInEmailIp', email, ip);
            const overIp = await throttle.hit('signInIp', ip);
            if (overEmailIp || overIp) {
              // A refused attempt is not a failed sign-in: it must not push either counter on.
              await throttle.release('signInEmailIp', email, ip);
              await throttle.release('signInIp', ip);
              throw new APIError('TOO_MANY_REQUESTS', {
                message: AUTH_COPY.tooManyAttempts,
                code: 'TOO_MANY_ATTEMPTS',
              });
            }
          }),
        },
        {
          matcher: onPath('/request-password-reset'),
          handler: createAuthMiddleware(async (ctx) => {
            const ip = clientIp(requestHeaders(ctx));
            const email = bodyEmail(ctx);
            const overIp = await throttle.hit('resetIp', ip);
            const overEmail = await throttle.hit('resetEmail', email);
            if (overIp || overEmail) {
              // Same answer as a real request (FR-16: never reveal anything), but no email.
              logger.warn({ limit: overIp ? 'resetIp' : 'resetEmail' }, 'password reset limited');
              return ctx.json({
                status: true,
                message: 'If this email exists in our system, check your email for the reset link',
              });
            }
            return undefined;
          }),
        },
        {
          matcher: onPath('/send-verification-email'),
          handler: createAuthMiddleware(async (ctx) => {
            if (await throttle.hit('verificationEmail', bodyEmail(ctx))) {
              throw new APIError('TOO_MANY_REQUESTS', {
                message: TOO_MANY_EMAILS,
                code: 'TOO_MANY_EMAILS',
              });
            }
          }),
        },
        {
          matcher: onPath('/reset-password'),
          handler: createAuthMiddleware(async (ctx) => {
            const body = ctx.body as { newPassword?: unknown; token?: unknown } | undefined;
            const password = typeof body?.newPassword === 'string' ? body.newPassword : '';
            const token = typeof body?.token === 'string' ? body.token : '';
            // Look up the account the token belongs to, for the "not your email" rule.
            const verification = token
              ? await ctx.context.internalAdapter.findVerificationValue(`reset-password:${token}`)
              : null;
            const user = verification
              ? await ctx.context.internalAdapter.findUserById(verification.value)
              : null;
            const issue = passwordIssue(password, user?.email ?? '');
            if (issue) {
              throw new APIError('BAD_REQUEST', { message: issue, code: 'PASSWORD_POLICY' });
            }
            if (await isPasswordBreached(password, { enabled: breachCheck, logger })) {
              throw new APIError('BAD_REQUEST', {
                message: AUTH_COPY.passwordBreached,
                code: 'PASSWORD_BREACHED',
              });
            }
          }),
        },
      ],
      after: [
        {
          matcher: onPath('/sign-in/email'),
          handler: createAuthMiddleware(async (ctx) => {
            const ip = clientIp(requestHeaders(ctx));
            const email = bodyEmail(ctx);
            const returned = ctx.context.returned;
            // A wrong email or password keeps the reservation made in the before hook.
            if (isAPIError(returned) && returned.statusCode === 401) return;
            if (isAPIError(returned)) {
              await throttle.release('signInEmailIp', email, ip);
            } else {
              // D-83: success clears the email and IP counter.
              await throttle.reset('signInEmailIp', email, ip);
            }
            await throttle.release('signInIp', ip);
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

export function createAuth(config: AuthConfig) {
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const breachCheck = config.breachCheck ?? true;
  const newOrgRequiresMfa = config.newOrgRequiresMfa ?? true;
  const rpId = config.passkey?.rpId ?? new URL(baseUrl).hostname;
  const passkeyOrigins = config.passkey?.origins?.length
    ? config.passkey.origins
    : [new URL(baseUrl).origin];
  const throttle = createThrottle(config.throttleStore ?? postgresThrottleStore, config.secret);
  const { logger } = config;
  const emailConfigured = config.sendEmail !== null;
  const sendEmail: SendEmail =
    config.sendEmail ??
    (async () => logger.warn({}, 'email is not configured (SMTP_URL); a message was not sent'));

  const auth = betterAuth({
    appName: 'Weir',
    baseURL: baseUrl,
    basePath: '/api/auth',
    secret: config.secret,
    trustedOrigins: [...new Set([baseUrl, ...passkeyOrigins])],
    database: drizzleAdapter(authDatabase(), {
      provider: 'pg',
      schema: authSchema,
      transaction: true,
    }),
    disabledPaths: DISABLED_PATHS,
    telemetry: { enabled: false },
    logger: {
      level: 'warn',
      log: (level, message) => {
        const scrubbed = scrubLogMessage(message);
        if (level === 'error') logger.error({ source: 'better-auth' }, scrubbed);
        else if (level === 'warn') logger.warn({ source: 'better-auth' }, scrubbed);
        else logger.debug({ source: 'better-auth' }, scrubbed);
      },
    },
    user: { modelName: 'user' },
    session: {
      expiresIn: SESSION_TTL_SECONDS,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
      // D-37, D-160: how the session was created, for organisations that require two-factor.
      additionalFields: {
        authMethod: { type: 'string', required: false, input: false, fieldName: 'authMethod' },
      },
    },
    databaseHooks: {
      session: {
        create: {
          // A signed-in call that replaces the session (turning two-factor on or off) keeps the
          // method of the session it replaces; a sign-in takes it from the endpoint. Every session
          // passes here before it is stored, so "Enforce SSO" (D-158) is checked here.
          before: async (session, ctx) => {
            const active = ctx?.context.session?.session as
              | { userId?: unknown; authMethod?: unknown }
              | undefined;
            const current =
              active?.userId === session.userId ? parseSignInMethod(active.authMethod) : null;
            const authMethod = current ?? signInMethodForPath(ctx?.path);
            await assertSessionAllowed(session.userId, authMethod);
            return { data: { ...session, authMethod } };
          },
        },
      },
    },
    verification: { storeIdentifier: 'hashed' },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: true,
      autoSignIn: false,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: RESET_TTL_SECONDS,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token }) => {
        const url = `${baseUrl}/reset-password?token=${encodeURIComponent(token)}`;
        await sendEmail(resetPasswordEmail({ to: user.email, name: user.name, url }));
      },
      onPasswordReset: async ({ user }) => {
        await sendEmail(
          passwordChangedEmail({
            to: user.email,
            name: user.name,
            forgotUrl: `${baseUrl}/forgot-password`,
          }),
        );
      },
    },
    emailVerification: {
      sendOnSignUp: false,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: VERIFICATION_TTL_SECONDS,
      sendVerificationEmail: async ({ user, token }) => {
        const url = `${baseUrl}/verify-email?token=${encodeURIComponent(token)}`;
        await sendEmail(verificationEmail({ to: user.email, name: user.name, url }));
      },
    },
    advanced: {
      cookiePrefix: 'weir',
      database: { generateId },
      ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
    },
    plugins: [
      organization({
        ac,
        roles,
        creatorRole: 'owner',
        allowUserToCreateOrganization: false,
        schema: {
          member: { fields: { organizationId: 'orgId' } },
          invitation: { fields: { organizationId: 'orgId' } },
        },
      }),
      // D-36, D-137: authenticator app codes and ten `xxxxx-xxxxx` recovery codes, both sealed
      // with the auth secret; five wrong codes end a pending sign-in; trust a device 30 days.
      twoFactor({
        issuer: TOTP_ISSUER,
        twoFactorTable: 'twoFactor',
        twoFactorCookieMaxAge: TWO_FACTOR_CHALLENGE_SECONDS,
        trustDeviceMaxAge: TRUST_DEVICE_SECONDS,
        backupCodeOptions: {
          storeBackupCodes: 'encrypted',
          customBackupCodesGenerate: () => generateRecoveryCodes(),
        },
      }),
      // FR-11, D-37: discoverable passkeys with user verification required, so a passkey sign-in
      // is two factors on its own and skips the code screen.
      passkey({
        rpID: rpId,
        rpName: 'Weir',
        origin: passkeyOrigins,
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      }),
      weirGuards(throttle, breachCheck, logger),
      // D-158: SSO sessions (server-only endpoint), and "Enforce SSO" before a password is checked.
      ssoPlugin(),
      ...(config.plugins ?? []),
    ],
  });

  return {
    auth,
    throttle,
    baseUrl,
    breachCheck,
    sendEmail,
    emailConfigured,
    newOrgRequiresMfa,
  };
}

export type Identity = ReturnType<typeof createAuth>;
export type Auth = Identity['auth'];
