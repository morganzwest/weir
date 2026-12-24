// The organisations the engine's `spend_alerts.check` cron job visits (D-284). weir_app cannot read
// spend alert rules across tenants, so this goes through the spend_alert_orgs() SECURITY DEFINER
// function (migration 0054), which returns the IDs of organisations with an active rule only; each
// organisation is then checked in withTenant().

import { appDatabase } from './client';
import { isId, type OrgId } from './ids';

/** Every organisation with at least one active spend alert rule, ordered by ID. */
export async function spendAlertOrgs(): Promise<OrgId[]> {
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string }>(
    'select org_id from spend_alert_orgs()',
  );
  return result.rows.map((row) => row.org_id).filter((id): id is OrgId => isId('org', id));
}
