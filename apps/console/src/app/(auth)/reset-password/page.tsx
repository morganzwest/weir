// Set a new password from the emailed link (FR-16). The token is checked when the page loads,
// without consuming it, so a used or expired link says so before anyone types a password.

import type { Metadata } from 'next';
import { resetTokenUsable } from '../../../server/auth-lookups';
import { ResetPasswordForm } from './reset-password-form';

export const dynamic = 'force-dynamic';

type Search = Promise<Record<string, string | string[] | undefined>>;

async function usableToken(params: Awaited<Search>): Promise<string | undefined> {
  const { token, error } = params;
  if (typeof token !== 'string' || token.length === 0 || token.length > 256 || error) {
    return undefined;
  }
  return (await resetTokenUsable(token)) ? token : undefined;
}

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Search;
}): Promise<Metadata> {
  const token = await usableToken(await searchParams);
  return { title: token ? 'Set a new password' : 'Link not valid' };
}

export default async function ResetPasswordPage({ searchParams }: { searchParams: Search }) {
  return <ResetPasswordForm token={await usableToken(await searchParams)} />;
}
