// Revoking every way into an account (T7.3, T7.4, D-168): its password and any other linked
// credential, its passkeys, its authenticator and recovery codes, and its sessions. Used when an
// identity provider or SCIM takes over an account whose email address nobody had proven (SSO JIT
// matching an unverified account) and when SCIM moves an account to another address, so whoever
// registered or prepared the account cannot keep signing in to it. Runs inside the caller's
// transaction; the auth tables are global (no RLS), granted to weir_app.

import { schema, type Tx, type UserId } from '@weir/db';
import { eq } from 'drizzle-orm';

const { accounts, passkeys, sessions, twoFactors, users } = schema;

/** Deletes the account's credentials, passkeys, two-factor rows and sessions. */
export async function revokeAccountAccess(tx: Tx, userId: UserId): Promise<void> {
  await tx.delete(accounts).where(eq(accounts.userId, userId));
  await tx.delete(passkeys).where(eq(passkeys.userId, userId));
  await tx.delete(twoFactors).where(eq(twoFactors.userId, userId));
  await tx.update(users).set({ twoFactorEnabled: false }).where(eq(users.id, userId));
  await tx.delete(sessions).where(eq(sessions.userId, userId));
}
