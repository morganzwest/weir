// Pre-authentication invitation lookup (FR-14, D-163). Like the API key lookup (D-86), the one
// invitation read that happens before the tenant is known: the accept page has only the link's
// secret. It goes through invitation_lookup() (SECURITY DEFINER, migration 0032), which returns
// at most the one row whose token_hash equals the given SHA-256; weir_app cannot read
// invitations across tenants. Everything else is read under withTenant() for that organisation.

import { appDatabase } from './client';
import type { InvitationId, OrgId } from './ids';

export interface InvitationRef {
  id: InvitationId;
  orgId: OrgId;
}

/** The invitation whose link secret hashes to `tokenHash` (64 lower-case hex), or null. */
export async function findInvitationByTokenHash(tokenHash: string): Promise<InvitationRef | null> {
  if (!/^[0-9a-f]{64}$/.test(tokenHash)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ id: string; org_id: string }>(
    'select id, org_id from invitation_lookup($1)',
    [tokenHash],
  );
  const row = result.rows[0];
  return row ? { id: row.id as InvitationId, orgId: row.org_id as OrgId } : null;
}
