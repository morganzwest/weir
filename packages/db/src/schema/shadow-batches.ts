// Shadow batches (D-323): many handled HubSpot tickets replayed against one agent version, each as
// a normal shadow run (`shadow_runs.batch_id`). The console stores the batch with its ticket list
// and queues one `agent.shadow_batch` job; the engine imports the tickets one at a time and queues
// their runs, saving each ticket's state in `items`. The summary is worked out from the runs.
// Row level security, grants and the updated_at trigger are hand-written in the migration.
//
// `items` holds ticket references and run IDs; `title` is the inbox's or list's label. Thread text
// stays on the runs. Batches are deleted with their runs by the retention sweep after the
// workspace's transcript days.

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgTable, text } from 'drizzle-orm/pg-core';
import type {
  AgentId,
  HubspotConnectionId,
  OrgId,
  ShadowBatchId,
  UserId,
  WorkspaceId,
} from '../ids';
import { agents } from './agents';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

export const SHADOW_BATCH_SOURCE_VALUES = ['inbox', 'tickets', 'batch'] as const;
export const SHADOW_BATCH_STATUS_VALUES = ['queued', 'importing', 'started', 'failed'] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Shadow batches of a workspace (D-323). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const shadowBatches = pgTable(
  'shadow_batches',
  {
    id: text('id').$type<ShadowBatchId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    /** The version every run replays (the live one when the batch started, D-261). */
    agentVersion: integer('agent_version'),
    /** D-322: the draft every run replays (frozen when the batch started); null otherwise. */
    draftSnapshot: jsonb('draft_snapshot').$type<Record<string, unknown>>(),
    source: text('source').$type<(typeof SHADOW_BATCH_SOURCE_VALUES)[number]>().notNull(),
    /** The batch whose tickets this one replays again, for `source = 'batch'`. */
    sourceBatchId: text('source_batch_id').$type<ShadowBatchId>(),
    /** The HubSpot connection the tickets are read through (no foreign key: it may be removed). */
    connectionId: text('connection_id').$type<HubspotConnectionId>(),
    inboxId: text('inbox_id'),
    closedFrom: isoTimestamp('closed_from'),
    closedTo: isoTimestamp('closed_to'),
    /** "Guests inbox, 1 to 8 Dec" or "12 tickets". */
    title: text('title').notNull(),
    status: text('status')
      .$type<(typeof SHADOW_BATCH_STATUS_VALUES)[number]>()
      .notNull()
      .default('queued'),
    /** System copy only: why the batch could not start. */
    reason: text('reason'),
    /** `shadowBatchItemSchema[]`: each ticket's reference, state and run. */
    items: jsonb('items').$type<unknown[]>().notNull(),
    total: integer('total').notNull(),
    attempts: integer('attempts').notNull().default(0),
    requestedBy: text('requested_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('shadow_batches_id_check', 'id', 'shb'),
    idCheck('shadow_batches_org_id_check', 'org_id', 'org'),
    idCheck('shadow_batches_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('shadow_batches_agent_id_check', 'agent_id', 'ag'),
    idCheck('shadow_batches_source_batch_id_check', 'source_batch_id', 'shb'),
    idCheck('shadow_batches_connection_id_check', 'connection_id', 'hsc'),
    idCheck('shadow_batches_requested_by_check', 'requested_by', 'usr'),
    foreignKey({
      name: 'shadow_batches_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'shadow_batches_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('shadow_batches_agent_idx').on(t.workspaceId, t.agentId, t.createdAt),
    index('shadow_batches_workspace_created_idx').on(t.workspaceId, t.createdAt),
    index('shadow_batches_org_id_idx').on(t.orgId),
    check(
      'shadow_batches_source_check',
      sql.raw(`"source" in (${list(SHADOW_BATCH_SOURCE_VALUES)})`),
    ),
    check(
      'shadow_batches_status_check',
      sql.raw(`"status" in (${list(SHADOW_BATCH_STATUS_VALUES)})`),
    ),
    check(
      'shadow_batches_agent_version_check',
      sql`${t.agentVersion} is null or ${t.agentVersion} >= 1`,
    ),
    check(
      'shadow_batches_inbox_check',
      sql`${t.inboxId} is null or ${t.inboxId} ~ '^[0-9]{1,30}$'`,
    ),
    check('shadow_batches_title_check', sql`length(${t.title}) between 1 and 300`),
    check('shadow_batches_reason_check', sql`coalesce(length(${t.reason}), 0) <= 1000`),
    check(
      'shadow_batches_items_check',
      sql`jsonb_typeof(${t.items}) = 'array' and jsonb_array_length(${t.items}) = ${t.total} and length(${t.items}::text) <= 100000`,
    ),
    check('shadow_batches_total_check', sql`${t.total} between 1 and 30 and ${t.attempts} >= 0`),
    check(
      'shadow_batches_draft_check',
      sql`${t.draftSnapshot} is null or (jsonb_typeof(${t.draftSnapshot}) = 'object' and length(${t.draftSnapshot}::text) <= 200000)`,
    ),
  ],
);
