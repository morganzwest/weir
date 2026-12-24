// Authenticator setup (D-36, D-137), for the signed-in user. Reached from Profile and security,
// or forced by an organisation's "Require two-factor" (T7.2, FR-10): the console's tenant guard
// sends a session without a second factor here with `next`, and the page names the organisations.

import { parseSignInMethod, sessionSatisfiesTwoFactor } from '@weir/auth';
import { defaultWorkspace, organisationsRequiringTwoFactor } from '@weir/core';
import { Button } from '@weir/ui';
import { ShieldCheck } from 'lucide-react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { safeNextPath } from '../../../../lib/safe-next-path';
import { overviewPath } from '../../../../lib/tenant-paths';
import { getSession, getSessionAfterAction } from '../../../../server/session';
import { AUTH_BUTTON, AuthHeading, AuthIcon, AuthStep } from '../../_components/fields';
import { setupView } from './setup-view';
import { TwoFactorSetup } from './two-factor-setup';

export const metadata: Metadata = { title: 'Set up two-factor authentication' };
export const dynamic = 'force-dynamic';

/** Where "Continue" and "Back to Weir" go: the overview of the user's default workspace. */
async function homeFor(user: { id: string; name: string }): Promise<string> {
  const target = await defaultWorkspace(user);
  return target ? overviewPath(target.orgSlug, target.workspaceId) : '/';
}

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function TwoFactorSetupPage({ searchParams }: { searchParams: Search }) {
  const { next } = await searchParams;
  // The first code replaces the session (Better Auth issues a new token once two-factor is on),
  // and Next.js re-renders this page inside that server action. Only `cookies()` sees the new
  // token there, so that render reads the session from the cookies as the action left them, and
  // keeps the setup flow mounted (two-factor is now on) so step 2 can show the recovery codes.
  const afterAction = (await headers()).has('next-action');
  const session = afterAction ? await getSessionAfterAction() : await getSession();
  const view = setupView({
    signedIn: session !== null,
    twoFactorEnabled:
      (session?.user as { twoFactorEnabled?: boolean | null } | undefined)?.twoFactorEnabled ===
      true,
    afterAction,
  });
  if (view === 'sign-in' || !session) redirect('/sign-in?next=/two-factor/setup');
  const home =
    typeof next === 'string' && safeNextPath(next) !== '/'
      ? safeNextPath(next)
      : await homeFor({ id: session.user.id, name: session.user.name });
  if (view === 'enabled') {
    return (
      <AuthStep>
        <AuthIcon tone="success">
          <ShieldCheck aria-hidden="true" />
        </AuthIcon>
        <AuthHeading
          title="Two-factor is on"
          subtitle="Signing in asks for a code from your authenticator app or a recovery code."
        />
        <Button asChild size="lg" className={AUTH_BUTTON}>
          <Link href={home}>Back to Weir</Link>
        </Button>
      </AuthStep>
    );
  }
  const satisfied = sessionSatisfiesTwoFactor({
    totpEnabled: false,
    signInMethod: parseSignInMethod((session.session as { authMethod?: unknown }).authMethod),
  });
  const requiredBy = satisfied
    ? []
    : (await organisationsRequiringTwoFactor({ id: session.user.id, name: session.user.name })).map(
        (org) => org.name,
      );
  return <TwoFactorSetup home={home} requiredBy={requiredBy} />;
}
