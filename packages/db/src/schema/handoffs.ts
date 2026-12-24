// Hand-offs to people (D-275 to D-278). Row level security, grants, the updated_at triggers and
// the freeze of returned rows are hand-written in the migration (migrations/0057_handoffs.sql); see
// BUILD_PLAN §3.1.
//
// - `conversation_handoffs`: a conversation (or a run without one) handed to the team: who, when
//   and why, the points it used and how each delivery went. While a conversation has an `open`
//   hand-off the router starts no agent turns for it; "Give back to agent" sets it `returned`.
//   `source_key` makes every producer idempotent (an event, a turn, a step attempt, a run).
// - `handoff_settings`: a workspace's hand-off points (bell role, Teams, HubSpot assignment and
//   comment). No row reads as the defaults.

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { HandoffId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

export const HANDOFF_STATUS_VALUES = ['open', 'returned'] as const;
export const HANDOFF_TRIGGER_VALUES = ['contract', 'failure', 'flow_step', 'run_failed'] as const;
export const HANDOFF_BELL_ROLE_VALUES = ['approver', 'builder', 'admin', 'owner'] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Who handed it off (the agent, the flow, or Weir for automatic hand-offs). */
export interface HandoffActorJson {
  kind: string;
  id: string;
  label: string;
}

/** Hand-offs of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const conversationHandoffs = pgTable(
  'conversation_handoffs',
  {
    id: text('id').$type<HandoffId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    status: text('status')
      .$type<(typeof HANDOFF_STATUS_VALUES)[number]>()
      .notNull()
      .default('open'),
    trigger: text('trigger').$type<(typeof HANDOFF_TRIGGER_VALUES)[number]>().notNull(),
    actor: jsonb('actor').$type<HandoffActorJson>().notNull(),
    /** Why, clipped to 500 characters (tenant data: never on the ledger, D-95). */
    reason: text('reason').notNull(),
    /** What the person needs to know, up to 2,000 characters. */
    summary: text('summary').notNull().default(''),
    /** The channel conversation handed off, or null for a run without one. */
    conversationId: text('conversation_id'),
    /** `webchat | hubspot` (the conversation's channel), null without a conversation. */
    channel: text('channel'),
    correlationId: text('correlation_id'),
    /** The `conversation.handoff` event, or the event that started the turn or run. */
    eventId: text('event_id'),
    runId: text('run_id'),
    agentId: text('agent_id'),
    /** Points used besides the bell: `hubspot`, `teams`. */
    points: text('points').array().notNull().default(sql`'{}'::text[]`),
    /** One per producer and cause: `evt:<id>`, `turn:<id>`, `step:<run:node:attempt>`, `run:<id>`. */
    sourceKey: text('source_key').notNull(),
    /** `{ guest?, hubspot? }`: how each delivery went (fixed copy only). */
    deliveries: jsonb('deliveries').$type<Record<string, unknown>>().notNull().default({}),
    returnedBy: text('returned_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    returnedAt: isoTimestamp('returned_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('conversation_handoffs_id_check', 'id', 'hof'),
    idCheck('conversation_handoffs_org_id_check', 'org_id', 'org'),
    idCheck('conversation_handoffs_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('conversation_handoffs_returned_by_check', 'returned_by', 'usr'),
    idCheck('conversation_handoffs_correlation_id_check', 'correlation_id', 'cor'),
    idCheck('conversation_handoffs_event_id_check', 'event_id', 'evt'),
    idCheck('conversation_handoffs_run_id_check', 'run_id', 'run'),
    idCheck('conversation_handoffs_agent_id_check', 'agent_id', 'ag'),
    foreignKey({
      name: 'conversation_handoffs_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // D-276: one open hand-off per conversation; a second raise finds the first.
    uniqueIndex('conversation_handoffs_open_unique')
      .on(t.workspaceId, t.conversationId)
      .where(sql`${t.status} = 'open' and ${t.conversationId} is not null`),
    uniqueIndex('conversation_handoffs_source_unique').on(t.workspaceId, t.sourceKey),
    index('conversation_handoffs_list_idx').on(t.workspaceId, t.createdAt.desc(), t.id.desc()),
    index('conversation_handoffs_org_id_idx').on(t.orgId),
    check(
      'conversation_handoffs_status_check',
      sql.raw(
        `("status" = 'open' and "returned_at" is null and "returned_by" is null) or ("status" = 'returned' and "returned_at" is not null)`,
      ),
    ),
    check(
      'conversation_handoffs_trigger_check',
      sql.raw(`"trigger" in (${list(HANDOFF_TRIGGER_VALUES)})`),
    ),
    check(
      'conversation_handoffs_actor_check',
      sql`jsonb_typeof(${t.actor}) = 'object' and ${t.actor} ? 'kind' and ${t.actor} ? 'label'`,
    ),
    check('conversation_handoffs_reason_check', sql`length(${t.reason}) between 1 and 500`),
    check('conversation_handoffs_summary_check', sql`length(${t.summary}) <= 2000`),
    check(
      'conversation_handoffs_conversation_check',
      sql`${t.conversationId} is null or length(${t.conversationId}) between 1 and 200`,
    ),
    check(
      'conversation_handoffs_channel_check',
      sql`(${t.conversationId} is null) = (${t.channel} is null) and (${t.channel} is null or ${t.channel} in ('webchat', 'hubspot'))`,
    ),
    check(
      'conversation_handoffs_points_check',
      sql`${t.points} <@ array['hubspot', 'teams']::text[]`,
    ),
    check('conversation_handoffs_source_key_check', sql`length(${t.sourceKey}) between 1 and 300`),
    check('conversation_handoffs_deliveries_check', sql`jsonb_typeof(${t.deliveries}) = 'object'`),
  ],
);

/** A workspace's hand-off points. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const handoffSettings = pgTable(
  'handoff_settings',
  {
    workspaceId: text('workspace_id').$type<WorkspaceId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    /** Whose bell hears a hand-off (`HANDOFF_BELL_ROLES`). */
    bellRole: text('bell_role')
      .$type<(typeof HANDOFF_BELL_ROLE_VALUES)[number]>()
      .notNull()
      .default('approver'),
    /** Post hand-off cards to the Teams channels that hear them. */
    teams: boolean('teams').notNull().default(true),
    /** Assign and comment in HubSpot for HubSpot conversations. */
    hubspot: boolean('hubspot').notNull().default(true),
    hubspotComment: boolean('hubspot_comment').notNull().default(true),
    /** `[{ connectionId, actorId, name }]`: who a HubSpot account's threads are assigned to. */
    hubspotAssignees: jsonb('hubspot_assignees')
      .$type<Record<string, unknown>[]>()
      .notNull()
      .default([]),
    updatedBy: text('updated_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('handoff_settings_org_id_check', 'org_id', 'org'),
    idCheck('handoff_settings_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('handoff_settings_updated_by_check', 'updated_by', 'usr'),
    foreignKey({
      name: 'handoff_settings_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('handoff_settings_org_id_idx').on(t.orgId),
    check(
      'handoff_settings_bell_role_check',
      sql.raw(`"bell_role" in (${list(HANDOFF_BELL_ROLE_VALUES)})`),
    ),
    check(
      'handoff_settings_assignees_check',
      sql`jsonb_typeof(${t.hubspotAssignees}) = 'array' and jsonb_array_length(${t.hubspotAssignees}) <= 20`,
    ),
  ],
);
