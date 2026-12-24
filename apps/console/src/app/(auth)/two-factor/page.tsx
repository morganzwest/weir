// The two-factor code screen (prototype auth.md §4, FR-10, D-137). Reached only from a password
// sign-in that Better Auth answered with a pending challenge (its signed two_factor cookie); a
// visit without one goes back to sign-in, and a signed-in visitor goes home.

import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { pendingTwoFactorEmail } from '../../../server/auth-lookups';
import { redirectIfSignedIn } from '../_components/redirect-if-signed-in';
import { TwoFactorForm } from './two-factor-form';

export const metadata: Metadata = { title: 'Two-factor authentication' };
export const dynamic = 'force-dynamic';

type Search = Promise<Record<string, string | string[] | undefined>>;

export default async function TwoFactorPage({ searchParams }: { searchParams: Search }) {
  const { next } = await searchParams;
  const nextPath = typeof next === 'string' ? next : undefined;
  await redirectIfSignedIn(nextPath);
  const pending = (await cookies()).getAll().some((c) => c.name.endsWith('weir.two_factor'));
  if (!pending) redirect('/sign-in');
  // auth.md §4: "Enter the 6-digit code for <pending email>." (fallback "your account").
  const email = await pendingTwoFactorEmail();
  return <TwoFactorForm next={nextPath} email={email ?? undefined} />;
}
