import { redirect } from 'next/navigation';

/** The old address of the sign-up form. The install's first account is created at /setup (FR-01). */
export default function SignUpPage() {
  redirect('/setup');
}
