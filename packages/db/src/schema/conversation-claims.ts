// Conversation claims (D-355, FR-23 as amended). Row level security, grants and the updated_at
// trigger are hand-written in the migration (migrations/0073_conversation_claims.sql); see
// BUILD_PLAN §3.1.
//
// `conversation_claims`: which agent answers a conversation when several agents that take turns
// could. The router writes it in the publish transaction: it keeps the conversation with its
// claimant while that agent can still answer and has answered in the last 7 days, otherwise it
// gives it to the next agent in turn. A hand-off to people deletes the claim. One row per
// conversation; `last_turn_at` is the event time of the claimant's last turn.

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import type { AgentId, OrgId, WorkspaceId } from '../ids';
import { agents } from './agents';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

/** Claims of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const conversationClaims = pgTable(
  'conversation_claims',
  {
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    conversationId: text('conversation_id').notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    /** The event time of the claimant's last turn here (the gateway's clock). */
    lastTurnAt: isoTimestamp('last_turn_at').notNull(),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'conversation_claims_pkey', columns: [t.workspaceId, t.conversationId] }),
    idCheck('conversation_claims_org_id_check', 'org_id', 'org'),
    idCheck('conversation_claims_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('conversation_claims_agent_id_check', 'agent_id', 'ag'),
    foreignKey({
      name: 'conversation_claims_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'conversation_claims_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('conversation_claims_agent_idx').on(t.workspaceId, t.agentId),
    index('conversation_claims_org_id_idx').on(t.orgId),
    check(
      'conversation_claims_conversation_check',
      sql`length(${t.conversationId}) between 1 and 200`,
    ),
  ],
);
