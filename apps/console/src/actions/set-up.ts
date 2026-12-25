'use server';

// First-run set-up (FR-01, ADR 0004): whoever holds the installer's one-time link creates the Owner
// account, the organisation and its "Production" workspace, and is signed in. The home page then
// sends them to two-factor set-up when the organisation requires it (FR-10) and to the set-up
// guide. The token is checked here again, not only on the page, and signUpOwner's transaction
// settles two people finishing together. The token, address and password are never logged.

import { clientIp, isPasswordBreached } from '@weir/auth';
import { isSetUpToken, isSignUpOpen, signUpOwner } from '@weir/core';
import { AUTH_COPY, signUpSchema } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getIdentity } from '../server/identity';

export type SetUpResult = {
  ok: false;
  formError?: string;
  fieldErrors?: Record<string, string>;
};

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'set-up' });

const errorName = (error: unknown) => (error instanceof Error ? { name: error.name } : {});

export async function setUpInstallAction(token: unknown, input: unknown): Promise<SetUpResult> {
  const { auth, throttle, breachCheck, newOrgRequiresMfa } = getIdentity();
  const requestHeaders = await headers();
  let target = '/';
  try {
    if (await throttle.hit('signUpIp', clientIp(requestHeaders))) {
      return { ok: false, formError: AUTH_COPY.setUpLimited };
    }
    if (!(await isSignUpOpen())) return { ok: false, formError: AUTH_COPY.setUpDone };
    if (!isSetUpToken(token)) return { ok: false, formError: AUTH_COPY.setUpLinkInvalid };

    const parsed = signUpSchema.safeParse(input);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path.map(String).join('.');
        if (key && !(key in fieldErrors)) fieldErrors[key] = issue.message;
      }
      return { ok: false, fieldErrors };
    }
    const data = parsed.data;
    if (await isPasswordBreached(data.password, { enabled: breachCheck, logger })) {
      return { ok: false, fieldErrors: { password: AUTH_COPY.passwordBreached } };
    }

    const context = await auth.$context;
    const result = await signUpOwner(data, {
      hashPassword: (password) => context.password.hash(password),
      requireMfa: newOrgRequiresMfa,
    });
    if (result.kind === 'closed') return { ok: false, formError: AUTH_COPY.setUpDone };
    // Only the holder of the set-up link can learn this.
    if (result.kind === 'existing') {
      return { ok: false, fieldErrors: { email: AUTH_COPY.setUpEmailTaken } };
    }
    logger.info({ orgId: result.orgId, userId: result.userId }, 'organisation created');

    try {
      await auth.api.signInEmail({
        body: { email: data.email, password: data.password },
        headers: requestHeaders,
      });
    } catch (error) {
      // The organisation exists, so the form must not be sent again: sign in by hand instead.
      logger.warn({ err: errorName(error) }, 'could not sign the new owner in');
      target = '/sign-in';
    }
  } catch (error) {
    logger.error({ action: 'set-up', err: errorName(error) }, 'set-up failed');
    return { ok: false, formError: AUTH_COPY.somethingWentWrong };
  }
  redirect(target);
}
