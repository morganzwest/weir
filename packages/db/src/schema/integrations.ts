// Integrations (D-218, D-219). Row level security, grants, the updated_at triggers and
// hubspot_poll_targets() are hand-written in the migration (migrations/0040_*.sql); see
// BUILD_PLAN §3.1.
//
// - `hubspot_connections`: a HubSpot account (portal) a workspace reads conversations and tickets
//   from and replies into. The private app token exists only inside `token_enc`, sealed by
//   @weir/vault for the purpose `hubspot-connection:<id>`. The cursors say how far the engine has
//   read; they start at the moment of connecting, so no backlog is answered. D-237 keeps the
//   account's channel accounts as last read (what WhatsApp, SMS and email message steps can send
//   on); D-238 adds instant delivery through webhooks, signed with the HubSpot app's client secret,
//   sealed in `webhook_secret_enc` (`hubspot-webhook:<id>`). D-242 adds "Connect with HubSpot"
//   (OAuth): `token_enc` then holds the current access token and `refresh_token_enc` the refresh
//   token (`hubspot-refresh:<id>`), both sealed; `token_expires_at` says when to renew it. D-313
//   routes the app's own webhooks and workflow actions to OAuth connections by portal
//   (hubspot_app_connections(), migration 0061); `workflow_actions` is the per-connection switch.
// - `hubspot_actions` (D-243): the built-in CRM actions an admin turned on for a connection. Each
//   one that is on has a connector contract, like an MCP tool (`mcp_tools`, D-167).
// - `notification_targets`: a Microsoft Teams channel (a Workflows webhook) that hears a chosen
//   set of notices. The URL carries its own signature, so it is sealed (`notification-target:<id>`)
//   and only its host is kept in clear for display.

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  ContractId,
  HubspotConnectionId,
  NotificationTargetId,
  OrgId,
  UserId,
  WorkspaceId,
} from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { contracts } from './contracts';
import { organisations, workspaces } from './core';

export const HUBSPOT_STATUS_VALUES = ['active', 'paused', 'failed'] as const;
export const HUBSPOT_AUTH_KIND_VALUES = ['private_app', 'oauth'] as const;
export const HUBSPOT_ACTION_VALUES = [
  'create_contact',
  'update_contact',
  'create_ticket',
  'update_ticket',
  'add_note',
  'associate',
] as const;
export const HUBSPOT_ACTION_RISK_VALUES = ['low', 'medium', 'high'] as const;
export const NOTIFICATION_TARGET_KIND_VALUES = ['teams'] as const;
export const NOTIFICATION_TARGET_STATUS_VALUES = ['active', 'paused'] as const;

const SEALED = `~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$'`;

/** HubSpot accounts of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const hubspotConnections = pgTable(
  'hubspot_connections',
  {
    id: text('id').$type<HubspotConnectionId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    /** HubSpot's account ID ("Hub ID"). Fixed at creation. */
    portalId: text('portal_id').notNull(),
    /** `app.hubspot.com` or a regional host, for links back to HubSpot. */
    uiDomain: text('ui_domain').notNull(),
    /**
     * The private app token, or (D-242) the current OAuth access token, sealed by the vault for
     * `hubspot-connection:<id>`. Never selected for display.
     */
    tokenEnc: text('token_enc').notNull(),
    /** D-242: how the connection signs in. */
    authKind: text('auth_kind')
      .$type<(typeof HUBSPOT_AUTH_KIND_VALUES)[number]>()
      .notNull()
      .default('private_app'),
    /** D-242: the OAuth refresh token sealed for `hubspot-refresh:<id>`. Never selected for display. */
    refreshTokenEnc: text('refresh_token_enc'),
    /** D-242: when the OAuth access token in `token_enc` expires. */
    tokenExpiresAt: isoTimestamp('token_expires_at'),
    /** D-242: the scopes HubSpot granted the OAuth app (empty for private app tokens). */
    scopes: text('scopes').array().notNull().default(sql`'{}'::text[]`),
    /** D-243: names the connection's action contracts (`<prefix>.<action>`); fixed once set. */
    actionPrefix: text('action_prefix'),
    /** The HubSpot user replies are sent as: `A-<userId>`. */
    replyAsActor: text('reply_as_actor').notNull(),
    replyAsName: text('reply_as_name').notNull(),
    /**
     * Inboxes to read. D-356: only these, unless `all_inboxes` is on; empty and off reads no
     * inbox (a "Connect with HubSpot" install before its set-up is finished).
     */
    inboxIds: text('inbox_ids').array().notNull().default(sql`'{}'::text[]`),
    /** D-356: read every inbox of the account, including inboxes added later. Never implied. */
    allInboxes: boolean('all_inboxes').notNull().default(false),
    /** Publish `hubspot.ticket.created` for new tickets. */
    tickets: boolean('tickets').notNull().default(true),
    /** Stop raising messages from a thread once a person from the team replied in it. */
    handoff: boolean('handoff').notNull().default(true),
    status: text('status')
      .$type<(typeof HUBSPOT_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    /** Messages newer than this are still to be read. */
    messagesAfter: isoTimestamp('messages_after').notNull(),
    /** Tickets created after this are still to be read. */
    ticketsAfter: isoTimestamp('tickets_after').notNull(),
    lastPolledAt: isoTimestamp('last_polled_at'),
    /** Fixed copy of the last failure (never HubSpot's words). */
    lastError: text('last_error'),
    /** D-237: the account's channel accounts as last read (`HubspotChannelAccount[]`). */
    channelAccounts: jsonb('channel_accounts').notNull().default(sql`'[]'::jsonb`),
    channelsReadAt: isoTimestamp('channels_read_at'),
    /** D-238: HubSpot calls Weir for new messages and tickets; polling slows down. */
    webhooks: boolean('webhooks').notNull().default(false),
    /** D-238: the HubSpot app's client secret sealed by the vault. Never selected for display. */
    webhookSecretEnc: text('webhook_secret_enc'),
    lastWebhookAt: isoTimestamp('last_webhook_at'),
    /**
     * D-313: HubSpot workflows may create Weir events through this connection ("Create Weir
     * event", Weir's HubSpot app; OAuth connections only). On by default: installing the app is
     * the opt-in.
     */
    workflowActions: boolean('workflow_actions').notNull().default(true),
    lastWorkflowActionAt: isoTimestamp('last_workflow_action_at'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('hubspot_connections_id_check', 'id', 'hsc'),
    idCheck('hubspot_connections_org_id_check', 'org_id', 'org'),
    idCheck('hubspot_connections_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('hubspot_connections_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'hubspot_connections_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    uniqueIndex('hubspot_connections_workspace_portal_unique').on(t.workspaceId, t.portalId),
    // D-243: hubspot_actions reference a connection within its workspace.
    unique('hubspot_connections_id_workspace_id_unique').on(t.id, t.workspaceId),
    uniqueIndex('hubspot_connections_workspace_action_prefix_unique').on(
      t.workspaceId,
      t.actionPrefix,
    ),
    index('hubspot_connections_org_id_idx').on(t.orgId),
    check('hubspot_connections_name_check', sql`length(${t.name}) between 3 and 100`),
    check('hubspot_connections_portal_id_check', sql.raw(`"portal_id" ~ '^[0-9]{1,20}$'`)),
    check('hubspot_connections_ui_domain_check', sql.raw(`"ui_domain" ~ '^[a-z0-9.-]{3,100}$'`)),
    check(
      'hubspot_connections_token_enc_check',
      sql.raw(`"token_enc" ${SEALED} and length("token_enc") <= 8192`),
    ),
    check(
      'hubspot_connections_reply_as_check',
      sql.raw(`"reply_as_actor" ~ '^A-[0-9]{1,20}$' and length("reply_as_name") between 1 and 200`),
    ),
    check('hubspot_connections_inbox_ids_check', sql`cardinality(${t.inboxIds}) <= 50`),
    check('hubspot_connections_status_check', sql`${t.status} in ('active', 'paused', 'failed')`),
    check('hubspot_connections_last_error_check', sql`coalesce(length(${t.lastError}), 0) <= 300`),
    check(
      'hubspot_connections_channel_accounts_check',
      sql`jsonb_typeof(${t.channelAccounts}) = 'array' and jsonb_array_length(${t.channelAccounts}) <= 200`,
    ),
    check(
      'hubspot_connections_webhook_secret_check',
      sql.raw(
        `("webhook_secret_enc" is null or ("webhook_secret_enc" ${SEALED} and length("webhook_secret_enc") <= 8192)) and (not "webhooks" or "webhook_secret_enc" is not null)`,
      ),
    ),
    // D-242: an OAuth connection has a sealed refresh token and an expiry; a private app has neither.
    check(
      'hubspot_connections_auth_check',
      sql.raw(
        `("auth_kind" = 'private_app' and "refresh_token_enc" is null and "token_expires_at" is null) or ("auth_kind" = 'oauth' and "refresh_token_enc" ${SEALED} and length("refresh_token_enc") <= 8192 and "token_expires_at" is not null)`,
      ),
    ),
    check(
      'hubspot_connections_scopes_check',
      sql.raw(
        `cardinality("scopes") <= 100 and array_to_string("scopes", ' ') ~ '^[a-z0-9._ -]*$'`,
      ),
    ),
    check(
      'hubspot_connections_action_prefix_check',
      sql.raw(`"action_prefix" is null or "action_prefix" ~ '^[a-z][a-z0-9_]{1,30}$'`),
    ),
  ],
);

/**
 * D-243: CRM actions of a HubSpot connection that an admin turned on at least once. RLS: rows of
 * `app.org_id` in `app.workspace_ids`.
 */
export const hubspotActions = pgTable(
  'hubspot_actions',
  {
    connectionId: text('connection_id').$type<HubspotConnectionId>().notNull(),
    /** One of the built-in actions (`HUBSPOT_ACTIONS`). */
    action: text('action').$type<(typeof HUBSPOT_ACTION_VALUES)[number]>().notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    enabled: boolean('enabled').notNull().default(false),
    /** The connector contract; stays set when the action is turned off (deprecated, never deleted). */
    contractId: text('contract_id').$type<ContractId>(),
    /** The admin's tier; null means the action's own (medium). */
    riskOverride: text('risk_override').$type<(typeof HUBSPOT_ACTION_RISK_VALUES)[number]>(),
    /** Agents' calls wait for a person (a flow with an approval step) instead of running. */
    requireApproval: boolean('require_approval').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'hubspot_actions_pkey', columns: [t.connectionId, t.action] }),
    idCheck('hubspot_actions_connection_id_check', 'connection_id', 'hsc'),
    idCheck('hubspot_actions_org_id_check', 'org_id', 'org'),
    idCheck('hubspot_actions_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('hubspot_actions_contract_id_check', 'contract_id', 'ctr'),
    foreignKey({
      name: 'hubspot_actions_connection_fk',
      columns: [t.connectionId, t.workspaceId],
      foreignColumns: [hubspotConnections.id, hubspotConnections.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'hubspot_actions_contract_fk',
      columns: [t.contractId, t.workspaceId],
      foreignColumns: [contracts.id, contracts.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'hubspot_actions_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // The engine finds an action by its contract.
    uniqueIndex('hubspot_actions_contract_unique').on(t.contractId),
    index('hubspot_actions_org_id_idx').on(t.orgId),
    check(
      'hubspot_actions_action_check',
      sql.raw(
        `"action" in ('create_contact', 'update_contact', 'create_ticket', 'update_ticket', 'add_note', 'associate')`,
      ),
    ),
    check(
      'hubspot_actions_risk_override_check',
      sql`${t.riskOverride} is null or ${t.riskOverride} in ('low', 'medium', 'high')`,
    ),
    check('hubspot_actions_enabled_check', sql`not ${t.enabled} or ${t.contractId} is not null`),
  ],
);

/** Teams channels of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const notificationTargets = pgTable(
  'notification_targets',
  {
    id: text('id').$type<NotificationTargetId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    kind: text('kind').$type<(typeof NOTIFICATION_TARGET_KIND_VALUES)[number]>().notNull(),
    name: text('name').notNull(),
    /** The webhook URL sealed by the vault. Never selected for display. */
    urlEnc: text('url_enc').notNull(),
    /** The webhook's host, for display. */
    urlHost: text('url_host').notNull(),
    /** Notice kinds this channel hears (`TEAMS_NOTICE_KINDS`). */
    kinds: text('kinds').array().notNull(),
    status: text('status')
      .$type<(typeof NOTIFICATION_TARGET_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    lastDeliveredAt: isoTimestamp('last_delivered_at'),
    /** Fixed copy of the last failure. */
    lastError: text('last_error'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('notification_targets_id_check', 'id', 'ntt'),
    idCheck('notification_targets_org_id_check', 'org_id', 'org'),
    idCheck('notification_targets_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('notification_targets_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'notification_targets_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    index('notification_targets_workspace_idx').on(t.workspaceId, t.status),
    index('notification_targets_org_id_idx').on(t.orgId),
    check('notification_targets_kind_check', sql`${t.kind} in ('teams')`),
    check('notification_targets_name_check', sql`length(${t.name}) between 3 and 100`),
    check(
      'notification_targets_url_enc_check',
      sql.raw(`"url_enc" ${SEALED} and length("url_enc") <= 16384`),
    ),
    check('notification_targets_url_host_check', sql.raw(`"url_host" ~ '^[a-z0-9.-]{3,253}$'`)),
    check(
      'notification_targets_kinds_check',
      sql.raw(
        `cardinality("kinds") between 1 and 7 and "kinds" <@ array['approval_needed', 'approval_decided', 'approval_sla_breached', 'run_failed', 'event_blocked', 'spend_alert', 'handoff_requested']::text[]`,
      ),
    ),
    check('notification_targets_status_check', sql`${t.status} in ('active', 'paused')`),
    check('notification_targets_last_error_check', sql`coalesce(length(${t.lastError}), 0) <= 300`),
  ],
);
