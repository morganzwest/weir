import type { Metadata } from 'next';
import { redirectIfSignedIn } from '../_components/redirect-if-signed-in';
import { SignUpForm } from './sign-up-form';

export const metadata: Metadata = { title: 'Create organisation' };
export const dynamic = 'force-dynamic';

export default async function SignUpPage() {
  await redirectIfSignedIn();
  return <SignUpForm />;
}
