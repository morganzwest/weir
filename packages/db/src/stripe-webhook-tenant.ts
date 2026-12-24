// The tenant of a Stripe connection named in a webhook URL (D-350). A Stripe webhook call names
// only the connection; weir_app cannot read connections across tenants, so this goes through the
// stripe_webhook_tenant() SECURITY DEFINER function (migration 0070), which returns the IDs of a
// connection, or nothing. The signing secret and settings are then read in withTenant().

import { appDatabase } from './client';
import { isId, type OrgId, type StripeConnectionId, type WorkspaceId } from './ids';

export interface StripeWebhookTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  connectionId: StripeConnectionId;
}

/** The connection's tenant, else null (also for malformed IDs). */
export async function stripeWebhookTenant(
  connectionId: string,
): Promise<StripeWebhookTenant | null> {
  if (!isId('stc', connectionId)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from stripe_webhook_tenant($1)',
    [connectionId],
  );
  const row = result.rows[0];
  if (!row || !isId('org', row.org_id) || !isId('ws', row.workspace_id)) return null;
  return {
    orgId: row.org_id as OrgId,
    workspaceId: row.workspace_id as WorkspaceId,
    connectionId: connectionId as StripeConnectionId,
  };
}
