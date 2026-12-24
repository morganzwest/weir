// Invitation acceptance (T7.5, FR-14, auth#9, D-163): the sign-up layout with the invitation's
// organisation, inviter and role. New people create their account here; people with an account
// sign in (and come back here) or, already signed in with the invited address, join with one
// click. Unknown, used, revoked and expired links say so. The page is anonymous: it finds the
// invitation only by the link's secret.

import { passwordSignInBlocked } from '@weir/auth';
import { viewInvitation } from '@weir/core';
import { MEMBERS_COPY, SSO_COPY } from '@weir/schemas';
import { Button } from '@weir/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { signOutAction } from '../../../../actions/auth';
import { getSession } from '../../../../server/session';
import { AUTH_BUTTON, AUTH_BUTTON_OUTLINE, AuthHeading } from '../../_components/fields';
import { AcceptExistingForm, AcceptNewForm } from './accept-forms';

export const metadata: Metadata = { title: 'Join organisation', referrer: 'no-referrer' };
export const dynamic = 'force-dynamic';

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const view = await viewInvitation(token);

  if (!view || view.state === 'expired') {
    return (
      <div className="wa-step w-full">
        <AuthHeading
          title={view ? 'Invitation expired' : 'Invitation not valid'}
          subtitle={view ? MEMBERS_COPY.invitationExpired : MEMBERS_COPY.invitationLinkInvalid}
        />
        <Button asChild variant="outline" size="lg" className={AUTH_BUTTON_OUTLINE}>
          <Link href="/sign-in">Back to sign in</Link>
        </Button>
      </div>
    );
  }

  const intro = `${view.inviterName} invited you to join ${view.organisationName} as ${/^[AEIOU]/.test(view.roleLabel) ? 'an' : 'a'} ${view.roleLabel}.`;
  const session = await getSession();

  if (session) {
    const matches = session.user.email.toLowerCase() === view.email;
    return (
      <div className="wa-step w-full">
        <AuthHeading align="left" title={`Join ${view.organisationName}`} subtitle={intro} />
        {matches ? (
          <AcceptExistingForm token={token} organisationName={view.organisationName} />
        ) : (
          <div className="grid gap-4">
            <p className="text-[15px] text-[var(--wa-muted)]">
              You are signed in as {session.user.email}. {MEMBERS_COPY.invitationWrongUser}
            </p>
            {/* Signing out comes back here, which then offers sign-in or a new account. */}
            <form action={signOutAction}>
              <input type="hidden" name="next" value={`/invite/${token}`} />
              <Button type="submit" variant="outline" size="lg" className={AUTH_BUTTON_OUTLINE}>
                Sign out
              </Button>
            </form>
          </div>
        )}
      </div>
    );
  }

  if (view.hasAccount) {
    const next = `/invite/${token}`;
    return (
      <div className="wa-step w-full">
        <AuthHeading align="left" title={`Join ${view.organisationName}`} subtitle={intro} />
        <p className="mb-[22px] text-[15px] text-[var(--wa-muted)]">
          {view.email} already has a Weir account. Sign in to accept the invitation.
        </p>
        <Button asChild size="lg" className={AUTH_BUTTON}>
          <Link
            href={`/sign-in?email=${encodeURIComponent(view.email)}&next=${encodeURIComponent(next)}`}
          >
            Sign in to accept
          </Link>
        </Button>
      </div>
    );
  }

  // The address's domain signs in with SSO only (D-158): no password form, which could create
  // the account but never sign in. Signing in through the IdP accepts the invitation.
  if (await passwordSignInBlocked(view.email, async () => null)) {
    return (
      <div className="wa-step w-full">
        <AuthHeading align="left" title={`Join ${view.organisationName}`} subtitle={intro} />
        <p className="mb-[22px] text-[15px] text-[var(--wa-muted)]">{SSO_COPY.required}</p>
        <Button asChild size="lg" className={AUTH_BUTTON}>
          <Link href={`/sign-in?email=${encodeURIComponent(view.email)}`}>Back to sign in</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="wa-step w-full">
      <AuthHeading align="left" title={`Join ${view.organisationName}`} subtitle={intro} />
      <AcceptNewForm token={token} email={view.email} />
    </div>
  );
}
