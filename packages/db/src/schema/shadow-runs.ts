// Shadow mode runs (D-320): a HubSpot ticket conversation that people handled, replayed against an
// agent in test mode. Row level security, grants and the updated_at trigger are hand-written in
// the migration.
//
// - The console imports the thread (guest messages and the team's replies, as text) and queues
//   the run; the engine writes one result per guest message (the agent's reply, the judge's
//   verdict and why, the passages it read) and settles the run with its tallies and cost.
// - `thread`, `results`, `title`, `guest_name` and `handled_by` are guest and team data: they
//   stay inside the tenant and never reach the ledger, logs or spans. Runs are deleted by the
//   retention sweep after the workspace's transcript days. The cost counts toward the agent's
//   daily budget (agent-spend.ts).

import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
} from 'drizzle-orm/pg-core';
import type {
  AgentId,
  HubspotConnectionId,
  OrgId,
  ShadowBatchId,
  ShadowRunId,
  UserId,
  WorkspaceId,
} from '../ids';
import { agents } from './agents';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';
import { shadowBatches } from './shadow-batches';

export const SHADOW_RUN_STATUS_VALUES = ['queued', 'running', 'completed', 'failed'] as const;
export const SHADOW_RUN_CHANNEL_VALUES = ['webchat', 'email', 'whatsapp', 'sms'] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Shadow runs of a workspace (D-320). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const shadowRuns = pgTable(
  'shadow_runs',
  {
    id: text('id').$type<ShadowRunId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    /**
     * The agent version replayed (D-261); null: the newest when the run started. For a draft run
     * (D-322), the live version the draft was started from.
     */
    agentVersion: integer('agent_version'),
    /** D-322: the draft replayed, frozen when the run was queued; null for a saved version. */
    draftSnapshot: jsonb('draft_snapshot').$type<Record<string, unknown>>(),
    /** D-323: the batch the run belongs to. */
    batchId: text('batch_id')
      .$type<ShadowBatchId>()
      .references(() => shadowBatches.id, { onDelete: 'set null' }),
    /** The HubSpot connection the thread was read through (no foreign key: it may be removed). */
    connectionId: text('connection_id').$type<HubspotConnectionId>(),
    portalId: text('portal_id'),
    ticketId: text('ticket_id'),
    threadId: text('thread_id').notNull(),
    /** The run "Run again" copied its thread from, if any. */
    sourceRunId: text('source_run_id').$type<ShadowRunId>(),
    /** The ticket's subject (or a fallback). Guest data. */
    title: text('title').notNull(),
    guestName: text('guest_name'),
    handledBy: text('handled_by'),
    channel: text('channel')
      .$type<(typeof SHADOW_RUN_CHANNEL_VALUES)[number]>()
      .notNull()
      .default('webchat'),
    status: text('status')
      .$type<(typeof SHADOW_RUN_STATUS_VALUES)[number]>()
      .notNull()
      .default('queued'),
    /** System copy only: why a run failed. */
    reason: text('reason'),
    /** `shadowThreadSchema`: the imported messages, oldest first. */
    thread: jsonb('thread').$type<unknown[]>().notNull(),
    /** Guest messages replayed. */
    total: integer('total').notNull(),
    /** `shadowResultSchema[]`, one per guest message once written. */
    results: jsonb('results').$type<unknown[]>().notNull().default(sql`'[]'::jsonb`),
    same: integer('same').notNull().default(0),
    better: integer('better').notNull().default(0),
    worse: integer('worse').notNull().default(0),
    handoff: integer('handoff').notNull().default(0),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    /** Integer micro-pence (D-118): every reply and judge call; counts toward the daily budget. */
    costMicroPence: bigint('cost_micro_pence', { mode: 'number' }).notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    requestedBy: text('requested_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    startedAt: isoTimestamp('started_at'),
    endedAt: isoTimestamp('ended_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('shadow_runs_id_check', 'id', 'shr'),
    idCheck('shadow_runs_org_id_check', 'org_id', 'org'),
    idCheck('shadow_runs_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('shadow_runs_agent_id_check', 'agent_id', 'ag'),
    idCheck('shadow_runs_connection_id_check', 'connection_id', 'hsc'),
    idCheck('shadow_runs_source_run_id_check', 'source_run_id', 'shr'),
    idCheck('shadow_runs_requested_by_check', 'requested_by', 'usr'),
    idCheck('shadow_runs_batch_id_check', 'batch_id', 'shb'),
    foreignKey({
      name: 'shadow_runs_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'shadow_runs_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // An agent's newest runs, and its spend today.
    index('shadow_runs_agent_idx').on(t.workspaceId, t.agentId, t.createdAt),
    // Retention: runs older than the transcript days.
    index('shadow_runs_workspace_created_idx').on(t.workspaceId, t.createdAt),
    index('shadow_runs_org_id_idx').on(t.orgId),
    // D-323: a batch's runs.
    index('shadow_runs_batch_idx').on(t.batchId),
    check('shadow_runs_status_check', sql.raw(`"status" in (${list(SHADOW_RUN_STATUS_VALUES)})`)),
    check(
      'shadow_runs_channel_check',
      sql.raw(`"channel" in (${list(SHADOW_RUN_CHANNEL_VALUES)})`),
    ),
    check(
      'shadow_runs_agent_version_check',
      sql`${t.agentVersion} is null or ${t.agentVersion} >= 1`,
    ),
    check(
      'shadow_runs_refs_check',
      sql`${t.threadId} ~ '^[0-9]{1,30}$' and (${t.ticketId} is null or ${t.ticketId} ~ '^[0-9]{1,30}$') and (${t.portalId} is null or ${t.portalId} ~ '^[0-9]{1,20}$')`,
    ),
    check('shadow_runs_title_check', sql`length(${t.title}) between 1 and 300`),
    check(
      'shadow_runs_names_check',
      sql`coalesce(length(${t.guestName}), 0) <= 120 and coalesce(length(${t.handledBy}), 0) <= 120`,
    ),
    check('shadow_runs_reason_check', sql`coalesce(length(${t.reason}), 0) <= 1000`),
    check(
      'shadow_runs_thread_check',
      sql`jsonb_typeof(${t.thread}) = 'array' and jsonb_array_length(${t.thread}) <= 120 and length(${t.thread}::text) <= 600000`,
    ),
    check(
      'shadow_runs_results_check',
      sql`jsonb_typeof(${t.results}) = 'array' and jsonb_array_length(${t.results}) <= 20 and length(${t.results}::text) <= 4000000`,
    ),
    check(
      'shadow_runs_counts_check',
      sql`${t.total} between 1 and 20 and ${t.same} >= 0 and ${t.better} >= 0 and ${t.worse} >= 0 and ${t.handoff} >= 0 and ${t.same} + ${t.better} + ${t.worse} + ${t.handoff} <= ${t.total}`,
    ),
    check(
      'shadow_runs_draft_check',
      sql`${t.draftSnapshot} is null or (jsonb_typeof(${t.draftSnapshot}) = 'object' and length(${t.draftSnapshot}::text) <= 200000)`,
    ),
    check(
      'shadow_runs_usage_check',
      sql`${t.tokensIn} >= 0 and ${t.tokensOut} >= 0 and ${t.costMicroPence} >= 0 and ${t.attempts} >= 0`,
    ),
  ],
);
