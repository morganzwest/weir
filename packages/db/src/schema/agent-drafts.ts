// Agent drafts (D-322): at most one unpublished configuration per model-driven agent. A draft
// holds the Configuration tab's settings as an agent snapshot (`agentSnapshotSchema`, the shape of
// `agent_versions.snapshot`); its knowledge, grants and subscriptions are always read from the
// live agent. Live turns and flow steps never read this table: only the Playground (when the draft
// is chosen) and Shadow mode do. Publishing applies it to the agent as a new version and deletes
// the row; discarding deletes it. Row level security, grants and the updated_at trigger are
// hand-written in the migration.
//
// The snapshot is configuration, not guest data. Its prompt never reaches the ledger: the draft
// entries carry versions and the names of changed settings only.

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type { AgentId, OrgId, UserId, WorkspaceId } from '../ids';
import { agents } from './agents';
import { users } from './auth';
import { typeIdCheck as idCheck, timestamps } from './columns';
import { organisations, workspaces } from './core';

/** Drafts of a workspace's agents. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const agentDrafts = pgTable(
  'agent_drafts',
  {
    /** One draft per agent. */
    agentId: text('agent_id').$type<AgentId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** The live version the draft was started from; null before versions began. */
    baseVersion: integer('base_version'),
    /** `agentSnapshotSchema` of kind `llm`: the draft's settings. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown>>().notNull(),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    updatedBy: text('updated_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('agent_drafts_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_drafts_org_id_check', 'org_id', 'org'),
    idCheck('agent_drafts_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_drafts_created_by_check', 'created_by', 'usr'),
    idCheck('agent_drafts_updated_by_check', 'updated_by', 'usr'),
    // A hard-deleted agent takes its draft with it (agents are soft-deleted, D-12).
    foreignKey({
      name: 'agent_drafts_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'agent_drafts_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('agent_drafts_workspace_idx').on(t.workspaceId),
    index('agent_drafts_org_id_idx').on(t.orgId),
    check(
      'agent_drafts_base_version_check',
      sql`${t.baseVersion} is null or ${t.baseVersion} >= 1`,
    ),
    check(
      'agent_drafts_snapshot_check',
      sql`jsonb_typeof(${t.snapshot}) = 'object' and ${t.snapshot}->>'kind' = 'llm' and length(${t.snapshot}::text) <= 200000`,
    ),
  ],
);
