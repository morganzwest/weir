// One organisation per install (ADR 0004, FR-01): the first person to sign up becomes its Owner,
// and everyone after that joins by invitation, SSO or SCIM.

import { installHasOrganisation } from '@weir/db';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Whether sign-up may create more than one organisation. `WEIR_ORGANISATIONS=many` is for test
 * suites, which create one per test. It is refused when NODE_ENV=production unless
 * WEIR_ALLOW_MANY_ORGANISATIONS=true, as the fake model providers are: the release gate runs
 * production builds against a seeded database.
 */
export function allowsManyOrganisations(env: Env = process.env): boolean {
  const mode = env.WEIR_ORGANISATIONS?.trim() || 'one';
  if (mode === 'one') return false;
  if (mode !== 'many') throw new Error('WEIR_ORGANISATIONS must be one or many.');
  if (env.NODE_ENV === 'production' && env.WEIR_ALLOW_MANY_ORGANISATIONS !== 'true') {
    throw new Error(
      'WEIR_ORGANISATIONS=many is not allowed in production. It is for test suites only.',
    );
  }
  return true;
}

/** Whether the sign-up page has anything to offer. `signUpOwner` makes the real decision. */
export async function isSignUpOpen(): Promise<boolean> {
  return allowsManyOrganisations() || !(await installHasOrganisation());
}
