// The plug-in knowledge sources the engine's `knowledge.sync` cron job visits (D-250). weir_app
// cannot read sources across tenants, so this goes through the knowledge_sync_targets() SECURITY
// DEFINER function (migration 0053), which returns the IDs of SharePoint sources whose next sync is
// due, and nothing else; each source is then synced in withTenant().

import { appDatabase } from './client';
import { isId, type KnowledgeSourceId, type OrgId, type WorkspaceId } from './ids';

export interface KnowledgeSyncTarget {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  sourceId: KnowledgeSourceId;
}

/** Every plug-in source whose sync is due, the longest overdue first (at most 500 per call). */
export async function knowledgeSyncTargets(): Promise<KnowledgeSyncTarget[]> {
  const db = await appDatabase();
  const result = await db.$client.query<{
    org_id: string;
    workspace_id: string;
    source_id: string;
  }>('select org_id, workspace_id, source_id from knowledge_sync_targets()');
  return result.rows
    .filter(
      (row) => isId('org', row.org_id) && isId('ws', row.workspace_id) && isId('ks', row.source_id),
    )
    .map((row) => ({
      orgId: row.org_id as OrgId,
      workspaceId: row.workspace_id as WorkspaceId,
      sourceId: row.source_id as KnowledgeSourceId,
    }));
}
