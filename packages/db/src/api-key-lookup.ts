// Pre-authentication API key lookup (SEC-04, D-86). The one tenant read that happens before the
// tenant is known: the api has only the bearer secret, whose first 12 characters name the key.
//
// It goes through the api_key_lookup() SECURITY DEFINER function (migration 0004), which returns
// at most the one row with that exact prefix; weir_app cannot read api_keys across tenants or
// read any secret hash directly. Every other api_keys query goes through withTenant().

import { appDatabase } from './client';
import type { ApiKeyId, OrgId, WorkspaceId } from './ids';
import { toIsoUtc } from './schema/columns';

/** What authenticating a request needs to know about a key. Includes the stored hash. */
export interface ApiKeyCredential {
  id: ApiKeyId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  /** Lower-case hex SHA-256 of the secret, to compare in constant time. */
  secretHash: string;
  scopes: string[];
  status: string;
  /** ISO 8601 UTC, or null when the key never expires. */
  expiresAt: string | null;
}

interface LookupRow {
  id: string;
  org_id: string;
  workspace_id: string;
  secret_hash: string;
  scopes: string[];
  status: string;
  expires_at: Date | string | null;
}

/**
 * The key whose prefix is `prefix`, in any tenant, or null. Malformed prefixes give null without
 * touching the table. The caller must still compare the hash and check status and expiry.
 */
export async function findApiKeyByPrefix(prefix: string): Promise<ApiKeyCredential | null> {
  const db = await appDatabase();
  const result = await db.$client.query<LookupRow>(
    'select id, org_id, workspace_id, secret_hash, scopes, status, expires_at from api_key_lookup($1)',
    [prefix],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id as ApiKeyId,
    orgId: row.org_id as OrgId,
    workspaceId: row.workspace_id as WorkspaceId,
    secretHash: row.secret_hash,
    scopes: row.scopes,
    status: row.status,
    expiresAt: row.expires_at === null ? null : toIsoUtc(row.expires_at),
  };
}
