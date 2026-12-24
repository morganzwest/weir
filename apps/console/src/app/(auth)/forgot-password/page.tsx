import type { Metadata } from 'next';
import { ForgotPasswordForm } from './forgot-password-form';

export const metadata: Metadata = { title: 'Reset password' };

type Search = Promise<Record<string, string | string[] | undefined>>;

/** auth.md §6: "Forgot password?" on sign-in carries the email already typed there. */
export default async function ForgotPasswordPage({ searchParams }: { searchParams: Search }) {
  const { email } = await searchParams;
  return <ForgotPasswordForm defaultEmail={typeof email === 'string' ? email.slice(0, 320) : ''} />;
}
