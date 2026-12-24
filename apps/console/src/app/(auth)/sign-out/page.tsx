// Sign-out confirmation (auth.md §5). The user menu in the app shell (T1.3) links here.

import { Button } from '@weir/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { signOutAction } from '../../../actions/auth';
import { signOutDescription } from '../../../lib/sign-out-copy';
import { getSession } from '../../../server/session';
import { AUTH_BUTTON, AUTH_BUTTON_OUTLINE, AuthHeading, AuthStep } from '../_components/fields';

export const metadata: Metadata = { title: 'Sign out' };
export const dynamic = 'force-dynamic';

export default async function SignOutPage() {
  const session = await getSession();
  if (!session) redirect('/sign-in');
  const hasAuthenticator =
    (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true;
  return (
    <AuthStep>
      <AuthHeading title="Sign out?" subtitle={signOutDescription(hasAuthenticator)} />
      <form action={signOutAction} className="flex flex-col gap-3">
        <Button type="submit" size="lg" className={AUTH_BUTTON}>
          Sign out
        </Button>
        <Button asChild variant="outline" size="lg" className={AUTH_BUTTON_OUTLINE}>
          <Link href="/">Cancel</Link>
        </Button>
      </form>
    </AuthStep>
  );
}
