// Agent turns (SPEC §10 `agent_turns`, FR-43, FR-47, FR-48, D-12, D-24, D-123): one row per agent
// and subscribed event. The router inserts it `queued` in the publish transaction (FR-23), the
// `agent.turn` worker claims it (`running`), records the decision (`action`, the contract call, the
// reply) as a checkpoint so a retried job does not call the model or publish again, and settles it
// (`completed`) together with its `agent.turn` ledger entry. Row level security, grants, the
// updated_at trigger and the tenant lookup for the worker are hand-written in the migration
// (migrations/0014_*.sql).
//
// `message` and `reply` are personal data kept inside the tenant (SEC-09); the ledger records only
// their lengths. DSAR (T6.2) and retention (T6.3) scrub them. D-272: `stream_text` holds a reply
// while it is being written live and is emptied when the turn settles, so neither has to scrub it.
// ADR 0008: `tool_progress` holds tool results until the turn decides; both scrub it, because an
// attempt that died can leave it behind.

import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
} from 'drizzle-orm/pg-core';
import type {
  AgentId,
  AgentTurnId,
  CorrelationId,
  EventId,
  MessageId,
  OrgId,
  WorkspaceId,
} from '../ids';
import { agents } from './agents';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';
import { events } from './gateway';

export const AGENT_TURN_STATUS_VALUES = ['queued', 'running', 'completed'] as const;
/** D-272 (REPLY_STREAM_STATES in @weir/schemas). */
export const AGENT_TURN_STREAM_STATE_VALUES = ['writing', 'done', 'discarded'] as const;
export const AGENT_TURN_ACTION_VALUES = [
  'answered',
  'called_contract',
  'blocked',
  'over_budget',
  'failed',
  'skipped',
] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Turns of a workspace's agents. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const agentTurns = pgTable(
  'agent_turns',
  {
    id: text('id').$type<AgentTurnId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    agentId: text('agent_id').$type<AgentId>().notNull(),
    /** The subscribed event the turn answers. */
    eventId: text('event_id')
      .$type<EventId>()
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    correlationId: text('correlation_id').$type<CorrelationId>().notNull(),
    /** The channel conversation (event `meta.conversationId` or `data.conversationId`), if any. */
    conversationId: text('conversation_id'),
    status: text('status')
      .$type<(typeof AGENT_TURN_STATUS_VALUES)[number]>()
      .notNull()
      .default('queued'),
    /** Set when the turn decided (still `running` until the reply is delivered). */
    action: text('action').$type<(typeof AGENT_TURN_ACTION_VALUES)[number]>(),
    /** `contract` when the model chose a contract, `reply` when it answered, else null. */
    intent: text('intent'),
    /** The guest's words (`data.message`). Personal data. */
    message: text('message'),
    /** Chunk and live-record references the prompt was built from (agentTurnRetrievedSchema). */
    retrieved: jsonb('retrieved').$type<unknown[]>().notNull().default([]),
    contractName: text('contract_name'),
    /** The contract version the tool was built from, pinned on publish (D-115). */
    contractVersion: integer('contract_version'),
    callEventId: text('call_event_id')
      .$type<EventId>()
      .references(() => events.id, { onDelete: 'restrict' }),
    /**
     * D-267: every tool call of the turn in order (agentTurnToolCallSchema): contract, version,
     * call event, connector or event, outcome. References only, never arguments or results.
     */
    toolCalls: jsonb('tool_calls').$type<unknown[]>().notNull().default([]),
    /**
     * ADR 0008: the tool calls and results so far of a turn that has not decided
     * (agentTurnProgressSchema), so a retried job does not call a tool again. Personal data. Null
     * once the decision is saved.
     */
    toolProgress: jsonb('tool_progress').$type<Record<string, unknown>>(),
    /** System copy only: the gateway's reason, or why the turn failed or was skipped. */
    reason: text('reason'),
    /** What the agent said back. Personal data. */
    reply: text('reply'),
    /** The conversation message that carried the reply. */
    replyMessageId: text('reply_message_id').$type<MessageId>(),
    /**
     * D-272: the reply as written so far while the model streams it (unmasked, personal data).
     * Null unless `streamState` is `writing`.
     */
    streamText: text('stream_text'),
    /** D-272: null (never streamed), `writing`, `done` (replaced by the message) or `discarded`. */
    streamState: text('stream_state').$type<(typeof AGENT_TURN_STREAM_STATE_VALUES)[number]>(),
    /** Provider and model that answered (the fallback's when `fallback`). */
    provider: text('provider'),
    model: text('model'),
    /** sha256 of the agent's system prompt in force (as on `agent.updated`, D-120). */
    systemPromptHash: text('system_prompt_hash'),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    /** Integer micro-pence (D-118); counts toward the agent's daily budget. */
    costMicroPence: bigint('cost_micro_pence', { mode: 'number' }).notNull().default(0),
    /** D-129: the model had no price, so `costMicroPence` counts it at the price list's ceiling. */
    costUnknown: boolean('cost_unknown').notNull().default(false),
    /** FR-48: answered by the organisation's fallback model. */
    fallback: boolean('fallback').notNull().default(false),
    /**
     * D-256: the rule of a Jev that decided the turn (`jevMatchSchema`: rule ID, position, name,
     * otherwise, action, warnings naming paths only); null for a model-driven agent's turn.
     */
    jevMatch: jsonb('jev_match').$type<Record<string, unknown>>(),
    /** D-261: the agent version the turn ran with (`agent_versions.version`); null before versions. */
    agentVersion: integer('agent_version'),
    /** Personal data values masked before the provider saw the prompt (FR-45). */
    piiMasked: integer('pii_masked').notNull().default(0),
    /** Worker attempts that claimed the turn. */
    attempts: integer('attempts').notNull().default(0),
    startedAt: isoTimestamp('started_at'),
    endedAt: isoTimestamp('ended_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('agent_turns_id_check', 'id', 'turn'),
    idCheck('agent_turns_org_id_check', 'org_id', 'org'),
    idCheck('agent_turns_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('agent_turns_agent_id_check', 'agent_id', 'ag'),
    idCheck('agent_turns_event_id_check', 'event_id', 'evt'),
    idCheck('agent_turns_correlation_id_check', 'correlation_id', 'cor'),
    idCheck('agent_turns_call_event_id_check', 'call_event_id', 'evt'),
    idCheck('agent_turns_reply_message_id_check', 'reply_message_id', 'msg'),
    // One turn per agent and event: the router's insert is idempotent (FR-23).
    unique('agent_turns_agent_event_unique').on(t.agentId, t.eventId),
    // Target of conversation_messages' tenant-preserving foreign key.
    unique('agent_turns_id_tenant_unique').on(t.id, t.orgId, t.workspaceId),
    foreignKey({
      name: 'agent_turns_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // Agents are soft-deleted (D-12), so a turn keeps naming its agent.
    foreignKey({
      name: 'agent_turns_agent_fk',
      columns: [t.agentId, t.workspaceId],
      foreignColumns: [agents.id, agents.workspaceId],
    }).onDelete('restrict'),
    // The causation trace (FR-26) reads a correlation's turns.
    index('agent_turns_correlation_idx').on(t.workspaceId, t.correlationId),
    // The event sheet's "What it triggered" and the Events table's agent indicator.
    index('agent_turns_event_idx').on(t.workspaceId, t.eventId),
    // Activity tab, usage today and the gateway's Budget check (FR-22 #4, FR-47).
    index('agent_turns_agent_created_idx').on(t.workspaceId, t.agentId, t.createdAt),
    // Conversation history for the prompt.
    index('agent_turns_conversation_idx')
      .on(t.workspaceId, t.conversationId, t.createdAt)
      .where(sql`${t.conversationId} is not null`),
    index('agent_turns_org_id_idx').on(t.orgId),
    // Retention sweep (T6.3, D-34): the turns of one day.
    index('agent_turns_workspace_created_idx').on(t.workspaceId, t.createdAt),
    check('agent_turns_status_check', sql.raw(`"status" in (${list(AGENT_TURN_STATUS_VALUES)})`)),
    check(
      'agent_turns_action_check',
      sql.raw(`"action" is null or "action" in (${list(AGENT_TURN_ACTION_VALUES)})`),
    ),
    // A queued turn has not decided; a completed one always has.
    check(
      'agent_turns_action_status_check',
      sql`(${t.status} <> 'queued' or ${t.action} is null) and (${t.status} <> 'completed' or ${t.action} is not null)`,
    ),
    check(
      'agent_turns_intent_check',
      sql`${t.intent} is null or ${t.intent} in ('contract', 'reply')`,
    ),
    check(
      'agent_turns_conversation_id_check',
      sql`${t.conversationId} is null or length(${t.conversationId}) between 1 and 200`,
    ),
    check('agent_turns_message_check', sql`${t.message} is null or length(${t.message}) <= 4000`),
    check('agent_turns_reply_check', sql`${t.reply} is null or length(${t.reply}) <= 4000`),
    check(
      'agent_turns_stream_state_check',
      sql.raw(
        `"stream_state" is null or "stream_state" in (${list(AGENT_TURN_STREAM_STATE_VALUES)})`,
      ),
    ),
    // Partial text only while writing, and never longer than a reply.
    check(
      'agent_turns_stream_text_check',
      sql`${t.streamText} is null or (coalesce(${t.streamState}, '') = 'writing' and length(${t.streamText}) <= 4000)`,
    ),
    check('agent_turns_reason_check', sql`${t.reason} is null or length(${t.reason}) <= 1000`),
    check('agent_turns_retrieved_check', sql`jsonb_typeof(${t.retrieved}) = 'array'`),
    check(
      'agent_turns_agent_version_check',
      sql`${t.agentVersion} is null or ${t.agentVersion} >= 1`,
    ),
    check(
      'agent_turns_jev_match_check',
      sql`${t.jevMatch} is null or jsonb_typeof(${t.jevMatch}) = 'object'`,
    ),
    check(
      'agent_turns_tool_calls_check',
      sql`jsonb_typeof(${t.toolCalls}) = 'array' and jsonb_array_length(${t.toolCalls}) <= 8`,
    ),
    check(
      'agent_turns_tool_progress_check',
      sql`${t.toolProgress} is null or jsonb_typeof(${t.toolProgress}) = 'object'`,
    ),
    check(
      'agent_turns_contract_check',
      sql.raw(
        `"contract_name" is null or (length("contract_name") <= 200 and "contract_name" ~ '^[a-z0-9_]+(\\.[a-z0-9_]+)+$')`,
      ),
    ),
    check(
      'agent_turns_contract_version_check',
      sql`${t.contractVersion} is null or (${t.contractVersion} >= 1 and ${t.contractName} is not null)`,
    ),
    check(
      'agent_turns_provider_check',
      // D-309: `jev` is a decision agent's turn that asked Jev (TypeSafe), with its usage.
      sql`${t.provider} is null or ${t.provider} in ('anthropic', 'openai', 'google', 'mistral', 'azure', 'jev')`,
    ),
    check(
      'agent_turns_model_check',
      sql`${t.model} is null or length(${t.model}) between 1 and 200`,
    ),
    check(
      'agent_turns_system_prompt_hash_check',
      sql`${t.systemPromptHash} is null or ${t.systemPromptHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'agent_turns_usage_check',
      sql`${t.tokensIn} >= 0 and ${t.tokensOut} >= 0 and ${t.costMicroPence} >= 0 and ${t.piiMasked} >= 0 and ${t.attempts} >= 0`,
    ),
  ],
);
