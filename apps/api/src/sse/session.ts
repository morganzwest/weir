// Console sessions on the api (D-90): the live stream accepts the console's Better Auth session
// cookie, validated by the same Better Auth configuration as apps/console (same secret, same base URL,
// so the same cookie name and signature). Sessions are read from the database on every call (no
// cookie cache, FR-15), so a signed-out or expired session is refused at once.

import { createAuth } from '@weir/auth';
import type { FastifyBaseLogger } from 'fastify';

interface StreamSession {
  user: { id: string; name: string };
  expiresAt: Date;
}

/** Validates the session cookie in `cookie`, or answers null. */
export type SessionLookup = (cookie: string) => Promise<StreamSession | null>;

export interface SessionAuthConfig {
  /** The console's public origin (BETTER_AUTH_URL). */
  baseUrl: string;
  /** BETTER_AUTH_SECRET, shared with apps/console. */
  secret: string;
}

/** No session support (BETTER_AUTH_* not configured): every cookie is refused. */
export const noSessions: SessionLookup = async () => null;

export function betterAuthSessionLookup(
  config: SessionAuthConfig,
  logger: FastifyBaseLogger,
): SessionLookup {
  const authLogger = logger.child({ component: 'auth' });
  const { auth } = createAuth({
    baseUrl: config.baseUrl,
    secret: config.secret,
    // Only session reads happen here; sign-in, reset and verification live in apps/console.
    sendEmail: async () => {
      throw new Error('The api does not send email.');
    },
    logger: {
      debug: (fields, message) => authLogger.debug(fields, message),
      info: (fields, message) => authLogger.info(fields, message),
      warn: (fields, message) => authLogger.warn(fields, message),
      error: (fields, message) => authLogger.error(fields, message),
    },
    breachCheck: false,
  });

  return async (cookie) => {
    const result = await auth.api.getSession({ headers: new Headers({ cookie }) });
    if (!result) return null;
    return {
      user: { id: result.user.id, name: result.user.name },
      expiresAt: new Date(result.session.expiresAt),
    };
  };
}
