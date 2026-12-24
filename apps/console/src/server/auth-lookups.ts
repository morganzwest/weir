// Read-only lookups for the auth pages, straight from Better Auth's own tables through its
// adapter: nothing here consumes a token or a challenge (auth.md §4, §6).

import { unsignCookieValue } from '@weir/auth';
import { cookies } from 'next/headers';
import { getIdentity } from './identity';

const TWO_FACTOR_COOKIE_SUFFIX = 'weir.two_factor';

const live = (verification: { expiresAt: Date | string } | null | undefined) =>
  verification !== null &&
  verification !== undefined &&
  new Date(verification.expiresAt).getTime() > Date.now();

/** True when a password reset token exists and has not expired (it is not consumed). */
export async function resetTokenUsable(token: string): Promise<boolean> {
  const context = await getIdentity().auth.$context;
  const verification = await context.internalAdapter.findVerificationValue(
    `reset-password:${token}`,
  );
  return live(verification);
}

/**
 * The email of the person a pending two-factor challenge belongs to, from Better Auth's signed
 * `two_factor` cookie, or null. Lets the code screen say which account it is for without putting
 * the address in the URL.
 */
export async function pendingTwoFactorEmail(): Promise<string | null> {
  const cookie = (await cookies()).getAll().find((c) => c.name.endsWith(TWO_FACTOR_COOKIE_SUFFIX));
  if (!cookie) return null;
  const context = await getIdentity().auth.$context;
  const identifier = unsignCookieValue(cookie.value, context.secret);
  if (!identifier) return null;
  const verification = await context.internalAdapter.findVerificationValue(identifier);
  if (!verification || !live(verification)) return null;
  const user = await context.internalAdapter.findUserById(verification.value);
  return user?.email ?? null;
}
