// Pre-authentication SSO discovery (FR-12, D-158). Like the API key lookup (D-86), the one SSO
// read that happens before the tenant is known: the sign-in page has only the work email.
//
// It goes through the sso_discover() SECURITY DEFINER function (migration 0030), which returns at
// most one row, only for a DNS-verified domain whose organisation has an enabled connection.
// weir_app cannot read sso_domains or sso_connections across tenants.

import { appDatabase } from './client';
import type { OrgId, UserId } from './ids';

export interface SsoDiscovery {
  orgId: OrgId;
  /** organisations.sso_enforced: password sign-in is refused for this domain. */
  enforced: boolean;
  /** The Owner who may still sign in with a password while enforced. */
  breakGlassUserId: UserId | null;
}

interface DiscoverRow {
  org_id: string;
  enforced: boolean;
  break_glass_user_id: string | null;
}

/** Lower-case domain of an email address, or null when it has none. */
export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at < 1 || at === email.length - 1) return null;
  return email
    .slice(at + 1)
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
}

/** The organisation that signs in this domain with SSO, or null. */
export async function discoverSsoDomain(domain: string): Promise<SsoDiscovery | null> {
  const normalised = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!normalised || normalised.length > 253) return null;
  const db = await appDatabase();
  const result = await db.$client.query<DiscoverRow>(
    'select org_id, enforced, break_glass_user_id from sso_discover($1)',
    [normalised],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    orgId: row.org_id as OrgId,
    enforced: row.enforced,
    breakGlassUserId: (row.break_glass_user_id ?? null) as UserId | null,
  };
}
