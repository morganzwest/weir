// One organisation per install (ADR 0004, FR-01): whoever holds the installer's one-time set-up
// link creates it and becomes its Owner, and everyone after that joins by invitation, SSO or SCIM.

import { createHash, timingSafeEqual } from 'node:crypto';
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

/** Whether set-up can still create an organisation. `signUpOwner` makes the real decision. */
export async function isSignUpOpen(): Promise<boolean> {
  return allowsManyOrganisations() || !(await installHasOrganisation());
}

/** Whether nobody has set this install up yet, so signing in has nothing to offer. */
export async function needsSetUp(): Promise<boolean> {
  return !allowsManyOrganisations() && !(await installHasOrganisation());
}

/** Shorter values could be guessed; the installer makes 64 hexadecimal characters. */
const SET_UP_TOKEN_MIN_LENGTH = 32;

function configuredSetUpToken(env: Env): string | null {
  const token = env.WEIR_SETUP_TOKEN?.trim() ?? '';
  return token.length >= SET_UP_TOKEN_MIN_LENGTH ? token : null;
}

/** Whether the server has a usable WEIR_SETUP_TOKEN. Without one no set-up link works. */
export function hasSetUpToken(env: Env = process.env): boolean {
  return configuredSetUpToken(env) !== null;
}

/**
 * Whether `candidate` is this server's set-up token. The token stays in the server's settings
 * after set-up, so callers also check `isSignUpOpen`: that is what makes the link work once.
 */
export function isSetUpToken(candidate: unknown, env: Env = process.env): boolean {
  const token = configuredSetUpToken(env);
  if (token === null || typeof candidate !== 'string') return false;
  // Digests have one length, so the comparison takes the same time whatever was sent.
  const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(candidate), digest(token));
}
