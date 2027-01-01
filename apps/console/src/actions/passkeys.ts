'use server';

// Passkey server actions (FR-11, D-37, D-160): registration from Profile and security, sign-in
// from the sign-in page, and removal. Each wraps Better Auth's passkey plugin through
// auth.api (its HTTP routes are closed), which keeps the WebAuthn challenge in a signed cookie set
// through nextCookies(). The browser runs the ceremony with @simplewebauthn/browser between the
// two calls. Logs carry user and passkey IDs only, never names, credentials or client data.

import { AUTH_COPY, passkeyNameSchema, SSO_COPY } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { isAPIError } from 'better-auth/api';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { safeNextPath } from '../lib/safe-next-path';
import { getIdentity } from '../server/identity';
import { getSession } from '../server/session';

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'passkeys' });

type Failure = { ok: false; formError: string; restart?: boolean | undefined };

const apiCode = (error: unknown) =>
  isAPIError(error) && typeof error.body?.code === 'string' ? error.body.code : undefined;

function failure(action: string, error: unknown, fallback: string): Failure {
  const code = apiCode(error);
  if (code === 'PREVIOUSLY_REGISTERED')
    return { ok: false, formError: AUTH_COPY.passkeyAlreadyRegistered };
  if (code === 'PASSKEY_NOT_FOUND') return { ok: false, formError: AUTH_COPY.passkeyUnknown };
  if (code === 'CHALLENGE_NOT_FOUND') return { ok: false, formError: AUTH_COPY.passkeyCancelled };
  // D-158: the person's email domain signs in with SSO only.
  if (code === 'SSO_REQUIRED') return { ok: false, formError: SSO_COPY.required };
  logger.warn(
    {
      action,
      code: code ?? null,
      err: error instanceof Error && !isAPIError(error) ? { name: error.name } : undefined,
    },
    'passkey action failed',
  );
  return { ok: false, formError: fallback };
}

/** WebAuthn options are plain JSON; the browser library takes them as they are. */
type Json = Record<string, unknown>;

// --- Registration (Profile and security) -----------------------------------------------------

export async function passkeyRegistrationOptionsAction(): Promise<
  { ok: true; options: Json } | Failure
> {
  const session = await getSession();
  if (!session) return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
  try {
    const options = await getIdentity().auth.api.generatePasskeyRegistrationOptions({
      headers: await headers(),
      query: { name: session.user.email },
    });
    return { ok: true, options: options as unknown as Json };
  } catch (error) {
    return failure('register-options', error, AUTH_COPY.somethingWentWrong);
  }
}

export async function verifyPasskeyRegistrationAction(input: {
  response: unknown;
  name: unknown;
}): Promise<{ ok: true } | (Failure & { fieldErrors?: Record<string, string> })> {
  const parsed = passkeyNameSchema.safeParse({ name: input.name ?? '' });
  if (!parsed.success) {
    return {
      ok: false,
      formError: '',
      fieldErrors: { name: parsed.error.issues[0]?.message ?? AUTH_COPY.passkeyNameInvalid },
    };
  }
  const session = await getSession();
  if (!session) return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
  try {
    const created = await getIdentity().auth.api.verifyPasskeyRegistration({
      headers: await headers(),
      body: {
        // biome-ignore lint/suspicious/noExplicitAny: the plugin validates the WebAuthn response itself.
        response: input.response as any,
        ...(parsed.data.name ? { name: parsed.data.name } : {}),
      },
    });
    logger.info(
      { userId: session.user.id, passkeyId: (created as { id?: string } | null)?.id ?? null },
      'passkey registered',
    );
    return { ok: true };
  } catch (error) {
    return failure('register', error, AUTH_COPY.passkeyFailed);
  }
}

// --- Sign-in (sign-in page) ------------------------------------------------------------------

export async function passkeySignInOptionsAction(): Promise<{ ok: true; options: Json } | Failure> {
  try {
    const options = await getIdentity().auth.api.generatePasskeyAuthenticationOptions({
      headers: await headers(),
    });
    return { ok: true, options: options as unknown as Json };
  } catch (error) {
    return failure('sign-in-options', error, AUTH_COPY.somethingWentWrong);
  }
}

/** Verifies the assertion and signs in (D-37: no code screen); redirects on success. */
export async function verifyPasskeySignInAction(
  input: { response: unknown },
  next?: string | undefined,
): Promise<Failure> {
  try {
    const result = await getIdentity().auth.api.verifyPasskeyAuthentication({
      headers: await headers(),
      // biome-ignore lint/suspicious/noExplicitAny: the plugin validates the WebAuthn response itself.
      body: { response: input.response as any },
    });
    logger.info({ userId: result.session.userId }, 'signed in with a passkey');
  } catch (error) {
    return failure('sign-in', error, AUTH_COPY.passkeyFailed);
  }
  redirect(safeNextPath(next));
}

// --- Manage (Profile and security) -----------------------------------------------------------

export async function removePasskeyAction(input: { id: unknown }): Promise<{ ok: true } | Failure> {
  const session = await getSession();
  if (!session) return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
  if (typeof input.id !== 'string') return { ok: false, formError: AUTH_COPY.somethingWentWrong };
  try {
    await getIdentity().auth.api.deletePasskey({
      headers: await headers(),
      body: { id: input.id },
    });
    logger.info({ userId: session.user.id, passkeyId: input.id }, 'passkey removed');
    return { ok: true };
  } catch (error) {
    return failure('remove', error, AUTH_COPY.somethingWentWrong);
  }
}
