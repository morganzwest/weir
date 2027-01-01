'use server';

// Two-factor server actions (FR-10, D-04, D-36, D-137): the code screen after a password sign-in
// and the authenticator setup. Each validates with the shared zod schema and calls Better Auth's
// two-factor plugin, which reads and sets its cookies through nextCookies(). Codes, secrets and
// recovery codes are never logged.

import {
  canTurnOffAuthenticator,
  groupSetupKey,
  normaliseRecoveryCode,
  RECOVERY_CODE_COUNT,
  totpSecretFromUri,
} from '@weir/auth';
import { organisationsRequiringTwoFactor } from '@weir/core';
import {
  AUTH_COPY,
  SSO_COPY,
  twoFactorChallengeSchema,
  twoFactorPasswordSchema,
  twoFactorVerifySchema,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { isAPIError } from 'better-auth/api';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { encode } from 'uqr';
import { safeNextPath } from '../lib/safe-next-path';
import { getIdentity } from '../server/identity';
import { getSession } from '../server/session';

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'two-factor' });

type Failure = {
  ok: false;
  formError?: string | undefined;
  fieldErrors?: Record<string, string> | undefined;
  /** The pending sign-in is gone (expired or too many wrong codes): start again. */
  restart?: boolean | undefined;
};

const apiCode = (error: unknown) =>
  isAPIError(error) && typeof error.body?.code === 'string' ? error.body.code : undefined;

function unexpected(action: string, error: unknown): Failure {
  logger.error(
    { action, err: error instanceof Error ? { name: error.name, message: error.message } : {} },
    'two-factor action failed',
  );
  return { ok: false, formError: AUTH_COPY.somethingWentWrong };
}

/** Maps Better Auth two-factor errors to the D-04 / D-137 copy. */
function codeFailure(error: unknown, recovery: boolean): Failure | null {
  switch (apiCode(error)) {
    case 'INVALID_CODE':
    case 'INVALID_BACKUP_CODE':
      return {
        ok: false,
        fieldErrors: { code: recovery ? AUTH_COPY.recoveryCodeInvalid : AUTH_COPY.otpInvalid },
      };
    case 'TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE':
      return { ok: false, formError: AUTH_COPY.twoFactorTooManyCodes, restart: true };
    case 'INVALID_TWO_FACTOR_COOKIE':
      return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
    case 'ACCOUNT_TEMPORARILY_LOCKED':
      return { ok: false, formError: AUTH_COPY.twoFactorLocked, restart: true };
    // D-158: SSO was enforced between the password and the code.
    case 'SSO_REQUIRED':
      return { ok: false, formError: SSO_COPY.required, restart: true };
    default:
      return null;
  }
}

// --- The code screen at sign-in (auth.md §4) -------------------------------------------------

export type TwoFactorResult = Failure;

/** Checks the authenticator or recovery code of a pending sign-in; redirects on success. */
export async function verifyTwoFactorAction(
  input: unknown,
  next?: string | undefined,
): Promise<TwoFactorResult> {
  const parsed = twoFactorChallengeSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, fieldErrors: { code: parsed.error.issues[0]?.message ?? '' } };
  }
  const { mode, code, trustDevice } = parsed.data;
  const { auth } = getIdentity();
  const requestHeaders = await headers();
  try {
    if (mode === 'totp') {
      await auth.api.verifyTOTP({ body: { code, trustDevice }, headers: requestHeaders });
    } else {
      await auth.api.verifyBackupCode({
        body: { code: normaliseRecoveryCode(code), trustDevice },
        headers: requestHeaders,
      });
    }
  } catch (error) {
    return codeFailure(error, mode === 'recovery') ?? unexpected('verify', error);
  }
  redirect(safeNextPath(next));
}

// --- Setup (D-36) ----------------------------------------------------------------------------

export type TwoFactorSetupResult =
  | {
      ok: true;
      /** QR modules of the otpauth URI, rendered as SVG by the page. */
      qr: boolean[][];
      /** The manual key in groups of four. */
      setupKey: string;
      /** Shown in step 2, after the first code proves the app works. */
      recoveryCodes: string[];
    }
  | Failure;

/** Step 1: confirms the password and issues a TOTP secret and recovery codes (not yet active). */
export async function startTwoFactorSetupAction(input: unknown): Promise<TwoFactorSetupResult> {
  const parsed = twoFactorPasswordSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, fieldErrors: { password: parsed.error.issues[0]?.message ?? '' } };
  }
  const session = await getSession();
  if (!session) return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
  try {
    const enabled = await getIdentity().auth.api.enableTwoFactor({
      body: { password: parsed.data.password, method: 'totp' },
      headers: await headers(),
    });
    if (enabled.method !== 'totp') {
      return unexpected('setup', new Error('unexpected two-factor setup answer'));
    }
    const { totpURI, backupCodes } = enabled;
    const secret = totpSecretFromUri(totpURI);
    if (!secret || backupCodes.length !== RECOVERY_CODE_COUNT) {
      return unexpected('setup', new Error('unexpected two-factor setup answer'));
    }
    return {
      ok: true,
      qr: encode(totpURI, { ecc: 'M', border: 2 }).data,
      setupKey: groupSetupKey(secret),
      recoveryCodes: backupCodes,
    };
  } catch (error) {
    const code = apiCode(error);
    if (code === 'INVALID_PASSWORD') {
      return { ok: false, fieldErrors: { password: AUTH_COPY.confirmPasswordFailed } };
    }
    if (code === 'TOTP_ALREADY_ENABLED') redirect('/two-factor/setup');
    return unexpected('setup', error);
  }
}

/** Step 1, "Verify": the first code turns two-factor on for the signed-in user. */
export async function confirmTwoFactorSetupAction(input: unknown): Promise<{ ok: true } | Failure> {
  const parsed = twoFactorVerifySchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, fieldErrors: { code: parsed.error.issues[0]?.message ?? '' } };
  }
  const session = await getSession();
  if (!session) return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
  try {
    await getIdentity().auth.api.verifyTOTP({
      body: { code: parsed.data.code },
      headers: await headers(),
    });
  } catch (error) {
    return codeFailure(error, false) ?? unexpected('confirm', error);
  }
  logger.info({ userId: session.user.id }, 'two-factor turned on');
  return { ok: true };
}

// --- Profile and security (T7.2, D-36, D-160) ------------------------------------------------

/** "Regenerate recovery codes": the password again, then ten new codes; the old ones stop working. */
export async function regenerateRecoveryCodesAction(
  input: unknown,
): Promise<{ ok: true; recoveryCodes: string[] } | Failure> {
  const parsed = twoFactorPasswordSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, fieldErrors: { password: parsed.error.issues[0]?.message ?? '' } };
  }
  const session = await getSession();
  if (!session) return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
  try {
    const { backupCodes } = await getIdentity().auth.api.generateBackupCodes({
      body: { password: parsed.data.password },
      headers: await headers(),
    });
    if (backupCodes.length !== RECOVERY_CODE_COUNT) {
      return unexpected('regenerate', new Error('unexpected recovery code answer'));
    }
    logger.info({ userId: session.user.id }, 'recovery codes regenerated');
    return { ok: true, recoveryCodes: backupCodes };
  } catch (error) {
    if (apiCode(error) === 'INVALID_PASSWORD') {
      return { ok: false, fieldErrors: { password: AUTH_COPY.confirmPasswordFailed } };
    }
    return unexpected('regenerate', error);
  }
}

/**
 * "Turn off" the authenticator app with the password. Refused while any organisation the person
 * belongs to requires two-factor (their next password sign-in would send them back to set-up).
 */
export async function turnOffTwoFactorAction(input: unknown): Promise<{ ok: true } | Failure> {
  const parsed = twoFactorPasswordSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, fieldErrors: { password: parsed.error.issues[0]?.message ?? '' } };
  }
  const session = await getSession();
  if (!session) return { ok: false, formError: AUTH_COPY.twoFactorExpired, restart: true };
  const requiring = await organisationsRequiringTwoFactor({
    id: session.user.id,
    name: session.user.name,
  });
  if (!canTurnOffAuthenticator({ requiredByAnyOrganisation: requiring.length > 0 })) {
    return { ok: false, formError: AUTH_COPY.twoFactorRequiredByOrg };
  }
  try {
    await getIdentity().auth.api.disableTwoFactor({
      body: { password: parsed.data.password },
      headers: await headers(),
    });
  } catch (error) {
    if (apiCode(error) === 'INVALID_PASSWORD') {
      return { ok: false, fieldErrors: { password: AUTH_COPY.confirmPasswordFailed } };
    }
    return unexpected('turn-off', error);
  }
  logger.info({ userId: session.user.id }, 'two-factor turned off');
  return { ok: true };
}
