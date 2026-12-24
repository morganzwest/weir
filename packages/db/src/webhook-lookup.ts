// Pre-authentication webhook lookup (FR-113, SEC-08, D-13, D-124). The one webhooks read that
// happens before the tenant is known: a signed delivery names only the workspace and the slug in
// its URL, and the api needs the sealed secret to check the signature.
//
// It goes through the webhook_lookup() SECURITY DEFINER function (migration 0015), which returns
// at most the one row with that workspace and slug; weir_app cannot read webhooks across
// tenants or read any sealed secret directly. Every other webhooks query goes through withTenant().

import { appDatabase } from './client';
import type { OrgId, WebhookId, WorkspaceId } from './ids';

/** What verifying a delivery needs to know about an endpoint. Includes the sealed secret. */
export interface WebhookCredential {
  id: WebhookId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  eventName: string;
  channel: 'webchat' | null;
  /** The signing secret sealed by the vault for `webhook:<id>`; open it, never log it. */
  secretEnc: string;
  /** Never `revoked`: the lookup skips revoked rows (D-165). */
  status: 'active' | 'disabled';
}

interface LookupRow {
  id: string;
  org_id: string;
  workspace_id: string;
  event_name: string;
  channel: string | null;
  secret_enc: string;
  status: string;
}

/**
 * The endpoint `slug` of workspace `workspaceId`, in any tenant, or null. Malformed values give
 * null without touching the table. The caller must still check the status and the signature.
 */
export async function findWebhookBySlug(
  workspaceId: string,
  slug: string,
): Promise<WebhookCredential | null> {
  const db = await appDatabase();
  const result = await db.$client.query<LookupRow>(
    'select id, org_id, workspace_id, event_name, channel, secret_enc, status from webhook_lookup($1, $2)',
    [workspaceId, slug],
  );
  const row = result.rows[0];
  if (!row || row.status === 'revoked') return null;
  return {
    id: row.id as WebhookId,
    orgId: row.org_id as OrgId,
    workspaceId: row.workspace_id as WorkspaceId,
    eventName: row.event_name,
    channel: row.channel === 'webchat' ? 'webchat' : null,
    secretEnc: row.secret_enc,
    status: row.status === 'active' ? 'active' : 'disabled',
  };
}
