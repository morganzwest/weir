'use server';

// Identity server actions (T1.1; FR-01, FR-10, FR-16, D-02, D-03, D-04). Each validates with the
// same zod schema as its form, calls Better Auth or a core service, and returns a form state.
// Messages never reveal whether an account exists (FR-16, D-84).

import { TOO_MANY_EMAILS } from '@weir/auth';
import {
  AUTH_COPY,
  forgotPasswordSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  SSO_COPY,
  signInSchema,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { isAPIError } from 'better-auth/api';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { ZodError } from 'zod';
import { safeNextPath } from '../lib/safe-next-path';
import { getIdentity } from '../server/identity';

type FieldErrors = Record<string, string>;

export type ActionResult<T extends object = object> =
  | ({ ok: true } & T)
  | { ok: false; formError?: string | undefined; fieldErrors?: FieldErrors | undefined };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'auth-actions' });

/** First message per field, keyed by the field's path. */
function fieldErrors(error: ZodError): FieldErrors {
  const result: FieldErrors = {};
  for (const issue of error.issues) {
    const key = issue.path.join('.');
    if (key && !(key in result)) result[key] = issue.message;
  }
  return result;
}

/** Logs an unexpected failure without personal data and returns the generic message. */
function unexpected(action: string, error: unknown): { ok: false; formError: string } {
  logger.error(
    { action, err: error instanceof Error ? { name: error.name, message: error.message } : {} },
    'auth action failed',
  );
  return { ok: false, formError: AUTH_COPY.somethingWentWrong };
}

const apiMessage = (error: unknown) =>
  isAPIError(error) && typeof error.body?.message === 'string' ? error.body.message : undefined;
const apiCode = (error: unknown) =>
  isAPIError(error) && typeof error.body?.code === 'string' ? error.body.code : undefined;

// The first account is created by ./set-up.ts, everyone else's by ./invitations.ts.

// --- Resend verification (D-03) --------------------------------------------------------------

export async function resendVerificationAction(input: unknown): Promise<ActionResult> {
  const parsed = resendVerificationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, formError: AUTH_COPY.somethingWentWrong };
  const { auth, emailConfigured } = getIdentity();
  if (!emailConfigured) return { ok: false, formError: AUTH_COPY.emailNotConfigured };
  try {
    await auth.api.sendVerificationEmail({
      body: { email: parsed.data.email },
      headers: await headers(),
    });
    return { ok: true };
  } catch (error) {
    if (apiCode(error) === 'TOO_MANY_EMAILS') return { ok: false, formError: TOO_MANY_EMAILS };
    return unexpected('resend-verification', error);
  }
}

// --- Sign in (FR-10, D-04, D-137) ------------------------------------------------------------

export type SignInResult = ActionResult | { ok: false; unverified: true; email: string };

export async function signInAction(
  input: unknown,
  next?: string | undefined,
): Promise<SignInResult> {
  const parsed = signInSchema.safeParse(input);
  if (!parsed.success) return { ok: false, fieldErrors: fieldErrors(parsed.error) };
  const { email, password } = parsed.data;
  const { auth, emailConfigured } = getIdentity();
  const requestHeaders = await headers();

  let twoFactor = false;
  try {
    const result = await auth.api.signInEmail({
      body: { email, password },
      headers: requestHeaders,
    });
    // D-137: a user with an authenticator gets no session yet, only the pending challenge.
    twoFactor = 'twoFactorRedirect' in result && result.twoFactorRedirect === true;
  } catch (error) {
    if (isAPIError(error)) {
      if (error.statusCode === 401) return { ok: false, formError: AUTH_COPY.signInFailed };
      if (error.statusCode === 429) {
        return { ok: false, formError: apiMessage(error) ?? AUTH_COPY.tooManyAttempts };
      }
      // D-158: the email's domain signs in with SSO only.
      if (error.statusCode === 403 && apiCode(error) === 'SSO_REQUIRED') {
        return { ok: false, formError: SSO_COPY.required };
      }
      if (error.statusCode === 403 && apiCode(error) === 'EMAIL_NOT_VERIFIED') {
        // The password was right, so saying the address is unverified reveals nothing new.
        if (!emailConfigured) return { ok: false, formError: AUTH_COPY.emailNotConfigured };
        try {
          await auth.api.sendVerificationEmail({ body: { email }, headers: requestHeaders });
        } catch (sendError) {
          if (apiCode(sendError) !== 'TOO_MANY_EMAILS') throw sendError;
        }
        return { ok: false, unverified: true, email };
      }
    }
    return unexpected('sign-in', error);
  }
  if (twoFactor) {
    const target = safeNextPath(next);
    redirect(target === '/' ? '/two-factor' : `/two-factor?next=${encodeURIComponent(target)}`);
  }
  redirect(safeNextPath(next));
}

// --- Sign out --------------------------------------------------------------------------------

/**
 * Signs out, then goes to sign-in, or to the form's `next` field when it is a safe same-origin
 * path (an invitation signs out and comes back to itself).
 */
export async function signOutAction(formData?: FormData): Promise<void> {
  const next = formData?.get('next');
  try {
    await getIdentity().auth.api.signOut({ headers: await headers() });
  } catch (error) {
    // An expired or missing session is already signed out.
    if (!isAPIError(error)) throw error;
  }
  const target = typeof next === 'string' ? safeNextPath(next) : '/';
  redirect(target === '/' ? '/sign-in' : target);
}

// --- Forgot and reset password (FR-16) -------------------------------------------------------

export type ForgotPasswordResult = ActionResult<{ email: string }>;

export async function forgotPasswordAction(input: unknown): Promise<ForgotPasswordResult> {
  const parsed = forgotPasswordSchema.safeParse(input);
  if (!parsed.success) return { ok: false, fieldErrors: fieldErrors(parsed.error) };
  const { auth, emailConfigured } = getIdentity();
  if (!emailConfigured) return { ok: false, formError: AUTH_COPY.emailNotConfigured };
  try {
    await auth.api.requestPasswordReset({
      body: { email: parsed.data.email, redirectTo: '/reset-password' },
      headers: await headers(),
    });
  } catch (error) {
    // Never reveal anything about the address (FR-16); log and show the same screen.
    unexpected('forgot-password', error);
  }
  return { ok: true, email: parsed.data.email };
}

export async function resetPasswordAction(input: unknown): Promise<ActionResult> {
  const parsed = resetPasswordSchema.safeParse(input);
  if (!parsed.success) {
    const errors = fieldErrors(parsed.error);
    if (errors.token) return { ok: false, formError: AUTH_COPY.resetLinkInvalid };
    return { ok: false, fieldErrors: errors };
  }
  try {
    await getIdentity().auth.api.resetPassword({
      body: { token: parsed.data.token, newPassword: parsed.data.password },
      headers: await headers(),
    });
  } catch (error) {
    const code = apiCode(error);
    if (code === 'PASSWORD_POLICY' || code === 'PASSWORD_BREACHED') {
      return {
        ok: false,
        fieldErrors: { password: apiMessage(error) ?? AUTH_COPY.passwordTooShort },
      };
    }
    if (isAPIError(error) && error.statusCode === 400) {
      return { ok: false, formError: AUTH_COPY.resetLinkInvalid };
    }
    return unexpected('reset-password', error);
  }
  redirect('/sign-in?reset=1');
}
