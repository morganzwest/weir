'use server';

// Invitation acceptance (T7.5, FR-14, D-03, D-04, D-36, D-163). A new person sets their name and
// password and is signed in; a signed-in person with the invited address joins with one click.
// Both land on the organisation's console, where the tenant guard sends them to two-factor set-up
// when the organisation requires it (D-160). Messages never include the address or the token,
// and nothing personal is logged.

import { isPasswordBreached, passwordSignInBlocked } from '@weir/auth';
import { acceptInvitationAsNewUser, acceptInvitationAsUser, viewInvitation } from '@weir/core';
import {
  AUTH_COPY,
  acceptInvitationNewSchema,
  isWeirError,
  SSO_COPY,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getIdentity } from '../server/identity';
import { getSession } from '../server/session';

export type AcceptResult =
  | { ok: true }
  | { ok: false; formError?: string; fieldErrors?: Record<string, string> };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'invitation-actions',
});

function failure(action: string, error: unknown): AcceptResult {
  if (error instanceof ValidationFailed) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of error.issues) {
      if (issue.path && !(issue.path in fieldErrors)) fieldErrors[issue.path] = issue.message;
    }
    return { ok: false, fieldErrors };
  }
  if (isWeirError(error)) return { ok: false, formError: error.detail };
  logger.error(
    { action, err: error instanceof Error ? { name: error.name } : {} },
    'invitation action failed',
  );
  return { ok: false, formError: AUTH_COPY.somethingWentWrong };
}

/** "Create account and join": new person, then signed in. */
export async function acceptInvitationNewAction(input: unknown): Promise<AcceptResult> {
  const parsed = acceptInvitationNewSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = issue.path.join('.');
      if (key && !(key in fieldErrors)) fieldErrors[key] = issue.message;
    }
    if (fieldErrors.token) return { ok: false, formError: AUTH_COPY.resetLinkInvalid };
    return { ok: false, fieldErrors };
  }
  const { auth, breachCheck } = getIdentity();
  let target: string;
  try {
    if (await isPasswordBreached(parsed.data.password, { enabled: breachCheck, logger })) {
      return { ok: false, fieldErrors: { password: AUTH_COPY.passwordBreached } };
    }
    // D-158: a domain that signs in with SSO only gets no password account (the sign-in below
    // would be refused after the invitation was used). Signing in through the IdP accepts it.
    const invited = await viewInvitation(parsed.data.token);
    if (invited && (await passwordSignInBlocked(invited.email, async () => null))) {
      return { ok: false, formError: SSO_COPY.required };
    }
    const context = await auth.$context;
    const accepted = await acceptInvitationAsNewUser(parsed.data, {
      hashPassword: (password) => context.password.hash(password),
    });
    logger.info({ orgId: accepted.orgId, userId: accepted.userId }, 'invitation accepted');
    await auth.api.signInEmail({
      body: { email: accepted.email, password: parsed.data.password },
      headers: await headers(),
    });
    target = `/${accepted.orgSlug}`;
  } catch (error) {
    return failure('accept-new', error);
  }
  redirect(target);
}

/** "Join {organisation}": the signed-in person with the invited address. */
export async function acceptInvitationAction(token: string): Promise<AcceptResult> {
  const session = await getSession();
  if (!session) redirect(`/sign-in?next=${encodeURIComponent(`/invite/${token}`)}`);
  let target: string;
  try {
    const accepted = await acceptInvitationAsUser(token, {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
    });
    logger.info({ orgId: accepted.orgId, userId: accepted.userId }, 'invitation accepted');
    target = `/${accepted.orgSlug}`;
  } catch (error) {
    return failure('accept', error);
  }
  redirect(target);
}
