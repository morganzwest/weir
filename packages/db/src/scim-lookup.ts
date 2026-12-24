// Pre-authentication SCIM token lookup (FR-13, ADR 0003, D-86 pattern). The api has only the
// bearer secret, whose first 12 characters name the token. It goes through the
// scim_token_lookup() SECURITY DEFINER function (migration 0034), which returns at most the one
// row with that exact prefix. Every other scim_tokens query goes through withTenant().

import { appDatabase } from './client';
import type { OrgId, ScimTokenId } from './ids';
import { toIsoUtc } from './schema/columns';

/** What authenticating a SCIM request needs to know about a token. Includes the stored hash. */
export interface ScimTokenCredential {
  id: ScimTokenId;
  orgId: OrgId;
  /** Lower-case hex SHA-256 of the secret, to compare in constant time. */
  secretHash: string;
  status: string;
  /** ISO 8601 UTC, or null when the token never expires. */
  expiresAt: string | null;
}

interface LookupRow {
  id: string;
  org_id: string;
  secret_hash: string;
  status: string;
  expires_at: Date | string | null;
}

/** The token whose prefix is `prefix`, in any tenant, or null. */
export async function findScimTokenByPrefix(prefix: string): Promise<ScimTokenCredential | null> {
  const db = await appDatabase();
  const result = await db.$client.query<LookupRow>(
    'select id, org_id, secret_hash, status, expires_at from scim_token_lookup($1)',
    [prefix],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id as ScimTokenId,
    orgId: row.org_id as OrgId,
    secretHash: row.secret_hash,
    status: row.status,
    expiresAt: row.expires_at === null ? null : toIsoUtc(row.expires_at),
  };
}
