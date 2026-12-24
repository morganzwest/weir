// Shared voices (D-230). Row level security, grants and the updated_at trigger are hand-written in
// the migration (migrations/0045_agent_voices.sql); see BUILD_PLAN §3.1.
//
// `agent_voices` holds a workspace's named reply styles (`replyStyleSchema`, D-222, D-231). An
// agent points at one with `agents.voice_id` and keeps only the settings it changes for itself in
// `agents.reply_style`; turns and agent steps read the voice when they start, so a change to the
// voice reaches every agent using it from its next turn. A voice in use is never deleted while an
// agent points at it: deleting one first gives those agents a custom copy (D-230).

import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { OrgId, UserId, VoiceId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, timestamps } from './columns';
import { organisations, workspaces } from './core';

/** Voices of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const agentVoices = pgTable(
  'agent_voices',
  {
    id: text('id').$type<VoiceId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    /** The whole reply style (`replyStyleSchema`); anything unreadable reads as the default. */
    style: jsonb('style').$type<Record<string, unknown>>().notNull().default({}),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('agent_voices_id_check', 'id', 'voice'),
    idCheck('agent_voices_org_id_check', 'org_id', 'org'),
    idCheck('agent_voices_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_voices_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'agent_voices_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Target of `agents_voice_fk`: an agent's voice is always in the agent's workspace.
    unique('agent_voices_id_workspace_id_unique').on(t.id, t.workspaceId),
    // Names are unique in the workspace, ignoring case.
    uniqueIndex('agent_voices_workspace_name_unique').on(t.workspaceId, sql`lower(${t.name})`),
    index('agent_voices_org_id_idx').on(t.orgId),
    check('agent_voices_name_check', sql`length(${t.name}) between 3 and 60`),
    check('agent_voices_style_check', sql`jsonb_typeof(${t.style}) = 'object'`),
  ],
);
