import { Button } from '@weir/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { getIdentity } from '../../../server/identity';
import { EnvelopeIcon } from '../_components/auth-icons';
import { AUTH_BUTTON_OUTLINE, AuthHeading, AuthIcon, AuthStep } from '../_components/fields';
import { redirectIfNotSetUp } from '../_components/redirect-if-not-set-up';
import { ForgotPasswordForm } from './forgot-password-form';

export const metadata: Metadata = { title: 'Reset password' };
export const dynamic = 'force-dynamic';

type Search = Promise<Record<string, string | string[] | undefined>>;

/** auth.md §6: "Forgot password?" on sign-in carries the email already typed there. */
export default async function ForgotPasswordPage({ searchParams }: { searchParams: Search }) {
  await redirectIfNotSetUp();
  if (!getIdentity().emailConfigured) {
    return (
      <AuthStep>
        <AuthIcon>
          <EnvelopeIcon />
        </AuthIcon>
        <AuthHeading
          title="This server cannot send email"
          subtitle="So it cannot send a password reset link. Ask whoever runs this server to set up email, then try again."
        />
        <Button asChild variant="outline" size="lg" className={AUTH_BUTTON_OUTLINE}>
          <Link href="/sign-in">Back to sign in</Link>
        </Button>
      </AuthStep>
    );
  }
  const { email } = await searchParams;
  return <ForgotPasswordForm defaultEmail={typeof email === 'string' ? email.slice(0, 320) : ''} />;
}
