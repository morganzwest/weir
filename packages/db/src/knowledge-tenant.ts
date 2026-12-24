// Tenant of a knowledge source, for the `knowledge.ingest` worker (D-121, as run_tenant() in
// D-104). An ingest job carries only source, document and generation IDs (SPEC §7.3), so the worker
// learns the tenant through the knowledge_source_tenant() SECURITY DEFINER function (migration
// 0013), which returns at most the organisation and workspace of the one source with that exact
// ID. Everything the worker then does goes through withTenant().

import { appDatabase } from './client';
import { isId, type OrgId, type WorkspaceId } from './ids';

/** Where a knowledge source lives. */
export interface KnowledgeSourceTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

/** The organisation and workspace of source `sourceId`, or null when there is no such source. */
export async function knowledgeSourceTenant(
  sourceId: string,
): Promise<KnowledgeSourceTenant | null> {
  if (!isId('ks', sourceId)) return null;
  const db = await appDatabase();
  const result = await db.$client.query<{ org_id: string; workspace_id: string }>(
    'select org_id, workspace_id from knowledge_source_tenant($1)',
    [sourceId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return { orgId: row.org_id as OrgId, workspaceId: row.workspace_id as WorkspaceId };
}
