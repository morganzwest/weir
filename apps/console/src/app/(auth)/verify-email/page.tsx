// Verification link landing page (D-03). Verifies on load and does not sign the user in: they
// sign in with their password next (D-84).

import { Button } from '@weir/ui';
import type { Metadata } from 'next';
import Link from 'next/link';
import { getIdentity } from '../../../server/identity';
import { CheckCircleIcon } from '../_components/auth-icons';
import {
  AUTH_BUTTON,
  AUTH_QUIET_LINK,
  AuthHeading,
  AuthIcon,
  AuthStep,
} from '../_components/fields';
import { ResendForm } from './resend-form';

export const metadata: Metadata = { title: 'Verify email' };
export const dynamic = 'force-dynamic';

type Search = Promise<Record<string, string | string[] | undefined>>;

/** The address the token was issued for, for prefilling sign-in. Read only after verification. */
function emailFromToken(token: string): string | undefined {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'),
    );
    return typeof payload.email === 'string' ? payload.email : undefined;
  } catch {
    return undefined;
  }
}

export default async function VerifyEmailPage({ searchParams }: { searchParams: Search }) {
  const { token } = await searchParams;
  let verified = false;
  if (typeof token === 'string' && token) {
    try {
      await getIdentity().auth.api.verifyEmail({ query: { token } });
      verified = true;
    } catch {
      verified = false;
    }
  }

  if (!verified) {
    return (
      <AuthStep>
        <AuthHeading
          title="Link not valid"
          subtitle="This link has expired or has already been used. Enter your email to get a new one."
        />
        <ResendForm />
        <p className="mt-[22px]">
          <Link href="/sign-in" className={AUTH_QUIET_LINK}>
            Back to sign in
          </Link>
        </p>
      </AuthStep>
    );
  }

  const email = typeof token === 'string' ? emailFromToken(token) : undefined;
  const href = email
    ? `/sign-in?verified=1&email=${encodeURIComponent(email)}`
    : '/sign-in?verified=1';
  return (
    <AuthStep>
      <AuthIcon tone="success">
        <CheckCircleIcon />
      </AuthIcon>
      <AuthHeading
        title="Email verified"
        subtitle="Your organisation is ready. Sign in to continue."
      />
      <Button asChild size="lg" className={AUTH_BUTTON}>
        <Link href={href}>Sign in</Link>
      </Button>
    </AuthStep>
  );
}
