import { SSO_COPY } from '@weir/schemas';
import type { Metadata } from 'next';
import { redirectIfNotSetUp } from '../_components/redirect-if-not-set-up';
import { redirectIfSignedIn } from '../_components/redirect-if-signed-in';
import { SignInForm } from './sign-in-form';

export const metadata: Metadata = { title: 'Sign in' };
export const dynamic = 'force-dynamic';

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;

export default async function SignInPage({ searchParams }: { searchParams: Search }) {
  const params = await searchParams;
  // A signed-in visitor goes where the link pointed, not always home.
  await redirectIfSignedIn(one(params.next));
  await redirectIfNotSetUp();
  let notice: { tone: 'success' | 'info'; message: string } | undefined;
  if (one(params.reset)) {
    notice = {
      tone: 'success',
      message: 'Your password has been changed. Sign in with your new password.',
    };
  } else if (one(params.verified)) {
    notice = { tone: 'success', message: 'Your email is verified. Sign in to continue.' };
  } else if (one(params.expired)) {
    // D-189: the live stream found the session gone (FR-15).
    notice = { tone: 'info', message: 'Your session has expired. Sign in again to continue.' };
  }
  // D-158: the assertion consumer service sends failed SSO sign-ins back here.
  const sso = one(params.sso);
  const error =
    sso === 'failed' ? SSO_COPY.failed : sso === 'no-access' ? SSO_COPY.noAccess : undefined;
  return (
    <SignInForm
      defaultEmail={one(params.email) ?? ''}
      next={one(params.next)}
      notice={notice}
      error={error}
    />
  );
}
