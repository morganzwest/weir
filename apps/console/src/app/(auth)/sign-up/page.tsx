import { isSignUpOpen } from '@weir/core';
import { AUTH_COPY } from '@weir/schemas';
import { Button } from '@weir/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { AUTH_BUTTON, AuthHeading, AuthStep } from '../_components/fields';
import { redirectIfSignedIn } from '../_components/redirect-if-signed-in';
import { SignUpForm } from './sign-up-form';

export const metadata: Metadata = { title: 'Create organisation' };
export const dynamic = 'force-dynamic';

export default async function SignUpPage() {
  await redirectIfSignedIn();
  // ADR 0004: one organisation per install. The action and signUpOwner refuse it too.
  if (!(await isSignUpOpen())) {
    return (
      <AuthStep>
        <AuthHeading title="Sign-up is closed" subtitle={AUTH_COPY.signUpClosed} />
        <Button asChild size="lg" className={AUTH_BUTTON}>
          <Link href="/sign-in">Sign in</Link>
        </Button>
      </AuthStep>
    );
  }
  return <SignUpForm />;
}
