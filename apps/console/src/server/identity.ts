// The console's Better Auth instance (T1.1), created on first use from the environment so that
// `next build` never needs database or SMTP settings. Server-only: imported by route handlers,
// server components and server actions.

import { createAuth, createSmtpSender, type Identity } from '@weir/auth';
import { createLogger } from '@weir/telemetry';
import { nextCookies } from 'better-auth/next-js';

let identity: Identity | undefined;

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set. See .env.example.`);
  }
  return value;
}

/** Fails fast on a weak secret: it signs every session cookie and token. */
function secret(): string {
  const value = required('BETTER_AUTH_SECRET');
  if (value.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must be at least 32 characters.');
  }
  return value;
}

export function getIdentity(): Identity {
  if (!identity) {
    const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'auth' });
    identity = createAuth({
      baseUrl: required('BETTER_AUTH_URL'),
      secret: secret(),
      sendEmail: createSmtpSender({
        url: required('SMTP_URL'),
        from: process.env.EMAIL_FROM ?? 'Weir <no-reply@weir.localhost>',
      }),
      logger,
      breachCheck: process.env.HIBP_ENABLED !== 'false',
      // D-160: WebAuthn relying party, by default the host and origin of BETTER_AUTH_URL.
      passkey: {
        rpId: process.env.PASSKEY_RP_ID || undefined,
        origins: process.env.PASSKEY_ORIGINS?.split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      },
      // FR-10: new organisations require two-factor unless the install turns the default off.
      newOrgRequiresMfa: process.env.WEIR_NEW_ORG_REQUIRE_MFA !== 'false',
      // Lets server actions set and clear the session cookie (must be the last plugin).
      plugins: [nextCookies()],
    });
  }
  return identity;
}
