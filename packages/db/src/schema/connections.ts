// Connections and conversation messages (SPEC §10 `connections`, §6.3 http and message steps,
// SEC-03, D-17, D-106). Row level security, grants and the updated_at trigger are hand-written in
// the migration (migrations/0008_*.sql); see BUILD_PLAN §3.1.
//
// A connection's base URL and header names are plain text (shown in pickers, checked against step
// URLs); the header values exist only inside `config_enc`, sealed by @weir/vault for the
// purpose `connection:<id>`, so a sealed value cannot be moved to another row or organisation.
//
// Conversation messages are what the webchat channel adapter stores for a conversation (outbound
// replies from message steps now, inbound guest messages with T3.10). The adapter writes one row
// per side-effect key (`runId:nodeId:firstAttempt`), so a repeated attempt sends nothing twice.
// Agent turns (T3.8, D-123) reply through the same adapter with the key `turn:<turnId>` and name
// their turn instead of a run and step.

import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type {
  AgentTurnId,
  ConnectionId,
  MessageId,
  OrgId,
  RunId,
  UserId,
  WorkspaceId,
} from '../ids';
import { agentTurns } from './agent-turns';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';
import { runs } from './runs';

/** Workspace connections. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const connections = pgTable(
  'connections',
  {
    id: text('id').$type<ConnectionId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** CONNECTION_KINDS in @weir/schemas; v1 has `http` only (D-17). */
    kind: text('kind').$type<'http'>().notNull().default('http'),
    name: text('name').notNull(),
    /** Normalised https base URL (parseConnectionBaseUrl); requests must stay inside it. */
    baseUrl: text('base_url').notNull(),
    /** Names of the stored headers, for display only; their values are sealed in `config_enc`. */
    headerNames: text('header_names').array().notNull().default(sql`'{}'::text[]`),
    /** `connectionSecretSchema` JSON sealed by the vault (SEC-03). Never selected for display. */
    configEnc: text('config_enc').notNull(),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('connections_id_check', 'id', 'conn'),
    idCheck('connections_org_id_check', 'org_id', 'org'),
    idCheck('connections_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('connections_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'connections_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('connections_workspace_idx').on(t.workspaceId, t.name),
    index('connections_org_id_idx').on(t.orgId),
    check('connections_kind_check', sql`${t.kind} in ('http')`),
    check('connections_name_check', sql`length(${t.name}) between 3 and 100`),
    check(
      'connections_base_url_check',
      sql.raw(`"base_url" ~ '^https://[^/?#@]+(/[^?#]*)?$' and length("base_url") <= 2000`),
    ),
    check('connections_header_names_check', sql`cardinality(${t.headerNames}) <= 10`),
    // Sealed text only (`cv<version>.`): a plaintext value cannot be stored by mistake.
    check(
      'connections_config_enc_check',
      sql.raw(`"config_enc" ~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$' and length("config_enc") <= 65536`),
    ),
  ],
);

export const CONVERSATION_CHANNEL_VALUES = ['webchat', 'hubspot'] as const;
export const MESSAGE_DIRECTION_VALUES = ['inbound', 'outbound'] as const;

/** Messages of a conversation (D-106). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const conversationMessages = pgTable(
  'conversation_messages',
  {
    id: text('id').$type<MessageId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** Opaque channel conversation ID (event `meta.conversationId`, D-27). */
    conversationId: text('conversation_id').notNull(),
    channel: text('channel').$type<(typeof CONVERSATION_CHANNEL_VALUES)[number]>().notNull(),
    direction: text('direction').$type<(typeof MESSAGE_DIRECTION_VALUES)[number]>().notNull(),
    /** The message text. Personal data: scrubbed by retention (D-34, T6.3). */
    body: text('body').notNull(),
    /** The run and step that sent an outbound message, if any. */
    runId: text('run_id').$type<RunId>(),
    nodeId: text('node_id'),
    /** The agent turn that sent an outbound reply, if any (D-123). */
    turnId: text('turn_id').$type<AgentTurnId>(),
    /**
     * `runId:nodeId:firstAttempt` of the sending step (SPEC §7.3) or `turn:<turnId>` of the
     * replying turn (D-123); unique per workspace.
     */
    idempotencyKey: text('idempotency_key'),
    test: boolean('test').notNull().default(false),
    sentAt: isoTimestamp('sent_at').notNull(),
    /** The channel's own ID of the delivered message (HubSpot, D-218); null until delivered. */
    externalId: text('external_id'),
    ...timestamps(),
  },
  (t) => [
    idCheck('conversation_messages_id_check', 'id', 'msg'),
    idCheck('conversation_messages_org_id_check', 'org_id', 'org'),
    idCheck('conversation_messages_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('conversation_messages_run_id_check', 'run_id', 'run'),
    idCheck('conversation_messages_turn_id_check', 'turn_id', 'turn'),
    // Retention sweep (T6.3, D-34): the messages of one day.
    index('conversation_messages_workspace_created_idx').on(t.workspaceId, t.createdAt),
    foreignKey({
      name: 'conversation_messages_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'conversation_messages_run_fk',
      columns: [t.runId, t.orgId, t.workspaceId],
      foreignColumns: [runs.id, runs.orgId, runs.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'conversation_messages_turn_fk',
      columns: [t.turnId, t.orgId, t.workspaceId],
      foreignColumns: [agentTurns.id, agentTurns.orgId, agentTurns.workspaceId],
    }).onDelete('restrict'),
    uniqueIndex('conversation_messages_idempotency_unique').on(t.workspaceId, t.idempotencyKey),
    index('conversation_messages_conversation_idx').on(t.workspaceId, t.conversationId, t.sentAt),
    index('conversation_messages_org_id_idx').on(t.orgId),
    // DSAR (T6.2): the messages a subject's runs sent.
    index('conversation_messages_run_idx')
      .on(t.workspaceId, t.runId)
      .where(sql`${t.runId} is not null`),
    check(
      'conversation_messages_conversation_id_check',
      sql`length(${t.conversationId}) between 1 and 200`,
    ),
    check('conversation_messages_channel_check', sql`${t.channel} in ('webchat', 'hubspot')`),
    check(
      'conversation_messages_external_id_check',
      sql`coalesce(length(${t.externalId}), 0) <= 200`,
    ),
    check('conversation_messages_direction_check', sql`${t.direction} in ('inbound', 'outbound')`),
    check('conversation_messages_body_check', sql`length(${t.body}) between 1 and 4000`),
    check(
      'conversation_messages_idempotency_key_check',
      sql`${t.idempotencyKey} is null or length(${t.idempotencyKey}) <= 300`,
    ),
    // A step-sent message names its run, step and key together; a turn's reply names its turn and
    // key (D-123); never both. A hand-off's line to the guest names only its key `handoff:<id>`
    // (D-276).
    check(
      'conversation_messages_source_check',
      sql`(${t.runId} is null) = (${t.nodeId} is null) and not (${t.runId} is not null and ${t.turnId} is not null) and ((${t.runId} is null and ${t.turnId} is null) = (${t.idempotencyKey} is null) or (${t.runId} is null and ${t.turnId} is null and ${t.idempotencyKey} like 'handoff:hof%'))`,
    ),
  ],
);
