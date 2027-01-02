// The flows the engine's `schedule.tick` cron job looks at (SPEC §7.3, ADR 0010). weir_app cannot
// read triggers across tenants, so this goes through the schedule_targets() SECURITY DEFINER
// function (migration 0080), which returns IDs of active schedule flows only; each flow is then
// read and published in withTenant().

import { appDatabase } from './client';
import { type FlowId, isId, type OrgId, type WorkspaceId } from './ids';

export interface ScheduleTarget {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  flowId: FlowId;
}

/** Every active flow with a published schedule, ordered by organisation, workspace and flow ID. */
export async function scheduleTargets(): Promise<ScheduleTarget[]> {
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string; flow_id: string }>(
    'select org_id, workspace_id, flow_id from schedule_targets()',
  );
  return result.rows
    .filter(
      (row) => isId('org', row.org_id) && isId('ws', row.workspace_id) && isId('flw', row.flow_id),
    )
    .map((row) => ({
      orgId: row.org_id as OrgId,
      workspaceId: row.workspace_id as WorkspaceId,
      flowId: row.flow_id as FlowId,
    }));
}
