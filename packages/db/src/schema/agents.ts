// Agents (SPEC §10 `agents`, `agent_knowledge`, `agent_subscriptions`; FR-40, FR-42, D-12,
// D-120, D-257 Jev). Row level security, grants, the updated_at triggers, the soft-delete guard and the
// foreign key from `agent_contracts` (T3.1) are hand-written in the migration
// (migrations/0012_*.sql); see BUILD_PLAN §3.1.
//
// - `agents` holds the configuration a turn or an agent step reads (FR-40). Deleting is a soft
//   delete (`deleted_at`, D-12) so turns, steps and the ledger keep resolving the name.
// - `agent_knowledge` lists the knowledge sources an agent may read (FR-40, FR-52). Its foreign
//   key to `knowledge_sources` arrives with that table (T3.6, D-120).
// - `agent_subscriptions` lists the events that start a turn (FR-23, FR-43); the router reads it by
//   `(workspace_id, event_name)` (T3.8).
//
// Money is integer pence (CONVENTIONS); the model must be priced (D-118, D-120).
//
// D-230: `agents.voice_id` points at a shared voice of the same workspace (`agent_voices`); with a
// voice, `reply_style` holds only the settings the agent changes for itself. D-232:
// `agent_previews` records the usage of "How this sounds" previews (no text), counted in the
// agent's spend (agent-spend.ts). Its RLS and grants are in migrations/0045_agent_voices.sql.

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  AgentId,
  AgentPreviewId,
  KnowledgeSourceId,
  OrgId,
  UserId,
  VoiceId,
  WorkspaceId,
} from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';
import { agentVoices } from './voices';

/** FR-21 event names, as on `contracts.name`. */
const EVENT_NAME = '^[a-z0-9_]+(\\.[a-z0-9_]+)+$';

/** Agents of a workspace (FR-40). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const agents = pgTable(
  'agents',
  {
    id: text('id').$type<AgentId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    purpose: text('purpose').notNull(),
    /**
     * D-257: `llm` (a model-driven agent) or `jev` (rules-based, no model). Fixed at creation: the
     * app role has no UPDATE grant on it.
     */
    kind: text('kind').$type<'llm' | 'jev'>().notNull().default('llm'),
    /** `PROVIDER_IDS` (FR-41). Set for `llm`, null for `jev` (D-257). */
    provider: text('provider'),
    /**
     * A priced chat model of the provider (D-118); for Azure OpenAI, the deployment name. Set for
     * `llm`, null for `jev`.
     */
    model: text('model'),
    /** Set for `llm`, null for `jev`. */
    systemPrompt: text('system_prompt'),
    /** 0 to 1 in steps of 0.1 (agents-pages §2.4). Set for `llm`, null for `jev`. */
    temperature: numeric('temperature', { precision: 2, scale: 1, mode: 'number' }),
    /** Max tokens per call, 256 to 32,000 (agents-pages §2.4). Set for `llm`, null for `jev`. */
    maxTokens: integer('max_tokens'),
    /**
     * SPEC `daily_budget_gbp`, held as integer pence (CONVENTIONS, mon#7). Set for `llm`; null for
     * `jev`, which spends nothing (D-257).
     */
    dailyBudgetPence: integer('daily_budget_pence'),
    /** D-256 rule set of a `jev` (`jevRulesSchema`); null for `llm`. */
    jevRules: jsonb('jev_rules').$type<Record<string, unknown>>(),
    /**
     * D-222 tone, length, chat or email, sign-off and guidance (`replyStyleSchema`); with a voice
     * (D-230), only the settings the agent changes for itself (`voiceOverridesSchema`).
     */
    replyStyle: jsonb('reply_style').$type<Record<string, unknown>>().notNull().default({}),
    /** D-230: the shared voice it uses, or null for its own (custom) style. */
    voiceId: text('voice_id').$type<VoiceId>(),
    /** D-267: connector tool calls one turn may make before it must answer (1 to 8). */
    maxToolCalls: integer('max_tool_calls').notNull().default(3),
    /** D-277: a failed turn also hands the conversation to people ("Hand off when something goes wrong"). */
    handoffOnFailure: boolean('handoff_on_failure').notNull().default(true),
    status: text('status').$type<'active' | 'paused'>().notNull().default('active'),
    /**
     * D-355: the HubSpot inboxes it answers (`hubspot:<portalId>:<inboxId>`); empty answers every
     * inbox. Live routing settings like `status`: not part of an agent version.
     */
    inboxKeys: text('inbox_keys').array().notNull().default(sql`'{}'::text[]`),
    /** D-355: takes turns with the other agents that do, so one of them answers a conversation. */
    takesTurns: boolean('takes_turns').notNull().default(false),
    /** D-355: who gets a new conversation first among agents that take turns (lowest first). */
    turnPriority: integer('turn_priority').notNull().default(100),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    /** D-12 soft delete: the row stays so turns, steps and the ledger keep resolving. */
    deletedAt: isoTimestamp('deleted_at'),
    deletedBy: text('deleted_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('agents_id_check', 'id', 'ag'),
    idCheck('agents_org_id_check', 'org_id', 'org'),
    idCheck('agents_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agents_created_by_check', 'created_by', 'usr'),
    idCheck('agents_deleted_by_check', 'deleted_by', 'usr'),
    idCheck('agents_voice_id_check', 'voice_id', 'voice'),
    foreignKey({
      name: 'agents_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // D-230: a voice of the agent's own workspace; a voice in use cannot be deleted.
    foreignKey({
      name: 'agents_voice_fk',
      columns: [t.voiceId, t.workspaceId],
      foreignColumns: [agentVoices.id, agentVoices.workspaceId],
    }).onDelete('restrict'),
    // Deleting a voice finds the agents that use it.
    index('agents_voice_idx').on(t.voiceId).where(sql`${t.voiceId} is not null`),
    // Target of the composite foreign keys below and on agent_contracts: joins stay in the
    // agent's workspace.
    unique('agents_id_workspace_id_unique').on(t.id, t.workspaceId),
    // D-120: names are unique among the workspace's agents that are not deleted, ignoring case.
    uniqueIndex('agents_workspace_name_unique')
      .on(t.workspaceId, sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} is null`),
    index('agents_org_id_idx').on(t.orgId),
    // D-117 disconnect pauses an organisation's agents on a provider.
    index('agents_org_provider_idx').on(t.orgId, t.provider).where(sql`${t.deletedAt} is null`),
    check('agents_name_check', sql`length(${t.name}) between 3 and 80`),
    check('agents_purpose_check', sql`length(${t.purpose}) between 1 and 500`),
    check(
      'agents_provider_check',
      sql`${t.provider} in ('anthropic', 'openai', 'google', 'mistral', 'azure')`,
    ),
    check('agents_model_check', sql`length(${t.model}) between 1 and 200`),
    check('agents_system_prompt_check', sql`length(${t.systemPrompt}) between 1 and 20000`),
    check('agents_temperature_check', sql`${t.temperature} between 0 and 1`),
    check('agents_max_tokens_check', sql`${t.maxTokens} between 256 and 32000`),
    check('agents_daily_budget_pence_check', sql`${t.dailyBudgetPence} between 100 and 10000000`),
    check('agents_status_check', sql`${t.status} in ('active', 'paused')`),
    check('agents_kind_check', sql`${t.kind} in ('llm', 'jev')`),
    // D-257: an `llm` agent has its model settings and no rules; a `jev` has rules and none of them.
    check(
      'agents_kind_fields_check',
      sql`(${t.kind} = 'llm' and ${t.provider} is not null and ${t.model} is not null and ${t.systemPrompt} is not null and ${t.temperature} is not null and ${t.maxTokens} is not null and ${t.dailyBudgetPence} is not null and ${t.jevRules} is null) or (${t.kind} = 'jev' and ${t.provider} is null and ${t.model} is null and ${t.systemPrompt} is null and ${t.temperature} is null and ${t.maxTokens} is null and ${t.dailyBudgetPence} is null and ${t.jevRules} is not null and jsonb_typeof(${t.jevRules}) = 'object')`,
    ),
    check('agents_reply_style_check', sql`jsonb_typeof(${t.replyStyle}) = 'object'`),
    check('agents_max_tool_calls_check', sql`${t.maxToolCalls} between 1 and 8`),
    check(
      'agents_inbox_keys_check',
      sql.raw(
        `cardinality("inbox_keys") <= 50 and array_to_string("inbox_keys", ',') ~ '^(hubspot:[0-9]{1,20}:[0-9]{1,30}(,hubspot:[0-9]{1,20}:[0-9]{1,30})*)?$'`,
      ),
    ),
    check('agents_turn_priority_check', sql`${t.turnPriority} between 1 and 999`),
    // `deleted_by` is set only together with `deleted_at` (it may be nulled when the user goes).
    check('agents_deleted_by_check_set', sql`${t.deletedBy} is null or ${t.deletedAt} is not null`),
  ],
);

/**
 * FR-40 knowledge an agent may read. RLS: rows of `app.org_id` in `app.workspace_ids`. Rows are
 * inserted and deleted, never updated.
 */
export const agentKnowledge = pgTable(
  'agent_knowledge',
  {
    agentId: text('agent_id').$type<AgentId>().notNull(),
    sourceId: text('source_id').$type<KnowledgeSourceId>().notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    grantedBy: text('granted_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'agent_knowledge_pkey', columns: [t.agentId, t.sourceId] }),
    idCheck('agent_knowledge_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_knowledge_source_id_check', 'source_id', 'ks'),
    idCheck('agent_knowledge_org_id_check', 'org_id', 'org'),
    idCheck('agent_knowledge_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_knowledge_granted_by_check', 'granted_by', 'usr'),
    foreignKey({
      name: 'agent_knowledge_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_knowledge_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // The Knowledge page lists a source's agents (T3.6).
    index('agent_knowledge_source_idx').on(t.sourceId),
    index('agent_knowledge_org_id_idx').on(t.orgId),
  ],
);

/**
 * FR-23 and FR-43 subscriptions: events that start a turn for the agent. RLS: rows of
 * `app.org_id` in `app.workspace_ids`. Rows are inserted and deleted, never updated.
 */
export const agentSubscriptions = pgTable(
  'agent_subscriptions',
  {
    agentId: text('agent_id').$type<AgentId>().notNull(),
    eventName: text('event_name').notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'agent_subscriptions_pkey', columns: [t.agentId, t.eventName] }),
    idCheck('agent_subscriptions_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_subscriptions_org_id_check', 'org_id', 'org'),
    idCheck('agent_subscriptions_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_subscriptions_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'agent_subscriptions_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_subscriptions_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // The agent-turn router (FR-23, T3.8) looks agents up by event name.
    index('agent_subscriptions_route_idx').on(t.workspaceId, t.eventName),
    index('agent_subscriptions_org_id_idx').on(t.orgId),
    check(
      'agent_subscriptions_event_name_check',
      sql.raw(`length("event_name") <= 200 and "event_name" ~ '${EVENT_NAME}'`),
    ),
  ],
);

/**
 * D-232: one "How this sounds" preview: who wrote it with which agent and model, and what it cost.
 * No text is kept. Counted in the agent's spend today (agent-spend.ts). RLS: rows of `app.org_id`
 * in `app.workspace_ids`. Rows are inserted, never updated.
 */
export const agentPreviews = pgTable(
  'agent_previews',
  {
    id: text('id').$type<AgentPreviewId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    /** Integer micro-pence (D-118). */
    costMicroPence: bigint('cost_micro_pence', { mode: 'number' }).notNull().default(0),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    createdAt: isoTimestamp('created_at').notNull().default(sql`now()`),
  },
  (t) => [
    idCheck('agent_previews_id_check', 'id', 'prv'),
    idCheck('agent_previews_org_id_check', 'org_id', 'org'),
    idCheck('agent_previews_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_previews_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_previews_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'agent_previews_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'agent_previews_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Spend today reads an agent's previews since midnight.
    index('agent_previews_agent_created_idx').on(t.workspaceId, t.agentId, t.createdAt),
    index('agent_previews_org_id_idx').on(t.orgId),
    check(
      'agent_previews_provider_check',
      sql`${t.provider} in ('anthropic', 'openai', 'google', 'mistral', 'azure')`,
    ),
    check('agent_previews_model_check', sql`length(${t.model}) between 1 and 200`),
    check(
      'agent_previews_usage_check',
      sql`${t.tokensIn} >= 0 and ${t.tokensOut} >= 0 and ${t.costMicroPence} >= 0`,
    ),
  ],
);
