// Aircall (D-351). Row level security, grants, the updated_at triggers and
// aircall_webhook_tenant() are hand-written in the migration (migrations/0071_*.sql); see
// BUILD_PLAN §3.1.
//
// - `aircall_connections`: an Aircall company a workspace receives call and contact events from and
//   runs actions against. The API ID and token exist only inside `credentials_enc` (JSON sealed by
//   @weir/vault for `aircall-connection:<id>`). Weir creates its own Aircall webhook when
//   connecting (its Aircall ID is kept in clear), or the admin adds one in Aircall (D-353); either
//   way the token Aircall puts in every payload is sealed in `webhook_token_enc`
//   (`aircall-webhook:<id>`). `triggers` are the Weir events the
//   connection publishes.
// - `aircall_actions`: the built-in actions an admin turned on for a connection. Each one that is
//   on has a connector contract, like `hubspot_actions` (D-243).

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { AircallConnectionId, ContractId, OrgId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { contracts } from './contracts';
import { organisations, workspaces } from './core';

export const AIRCALL_STATUS_VALUES = ['active', 'paused', 'failed'] as const;
export const AIRCALL_TRIGGER_VALUES = [
  'aircall.call.missed',
  'aircall.call.ended',
  'aircall.voicemail.left',
  'aircall.call.tagged',
  'aircall.contact.created',
] as const;
export const AIRCALL_ACTION_VALUES = [
  'comment_call',
  'tag_call',
  'upsert_contact',
  'insight_card',
] as const;
export const AIRCALL_ACTION_RISK_VALUES = ['low', 'medium', 'high'] as const;

const SEALED = `~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$'`;
const quoted = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Aircall companies of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const aircallConnections = pgTable(
  'aircall_connections',
  {
    id: text('id').$type<AircallConnectionId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    /** The Aircall company's name as read when connecting (display only). */
    companyName: text('company_name'),
    /** `{"apiId","apiToken"}` sealed by the vault for `aircall-connection:<id>`. Never displayed. */
    credentialsEnc: text('credentials_enc').notNull(),
    /**
     * Weir's webhook in Aircall; null when none could be created (no public URL, refused) or the
     * admin added the webhook in Aircall themselves (D-353).
     */
    webhookId: text('webhook_id'),
    /**
     * The webhook's token sealed for `aircall-webhook:<id>`, from Weir's webhook or pasted by the
     * admin for their own. Never selected for display.
     */
    webhookTokenEnc: text('webhook_token_enc'),
    /** Weir events this connection publishes (`AIRCALL_EVENTS`). */
    triggers: text('triggers')
      .array()
      .notNull()
      .default(sql.raw(`array[${quoted(AIRCALL_TRIGGER_VALUES)}]::text[]`)),
    status: text('status')
      .$type<(typeof AIRCALL_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    lastWebhookAt: isoTimestamp('last_webhook_at'),
    /** Fixed copy of the last failure (never Aircall's words). */
    lastError: text('last_error'),
    /** Names the connection's action contracts (`<prefix>.<action>`); fixed once set. */
    actionPrefix: text('action_prefix'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('aircall_connections_id_check', 'id', 'acn'),
    idCheck('aircall_connections_org_id_check', 'org_id', 'org'),
    idCheck('aircall_connections_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('aircall_connections_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'aircall_connections_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // aircall_actions reference a connection within its workspace.
    unique('aircall_connections_id_workspace_id_unique').on(t.id, t.workspaceId),
    uniqueIndex('aircall_connections_workspace_name_unique').on(t.workspaceId, t.name),
    uniqueIndex('aircall_connections_workspace_action_prefix_unique').on(
      t.workspaceId,
      t.actionPrefix,
    ),
    index('aircall_connections_org_id_idx').on(t.orgId),
    check('aircall_connections_name_check', sql`length(${t.name}) between 3 and 100`),
    check(
      'aircall_connections_company_name_check',
      sql`coalesce(length(${t.companyName}), 0) <= 200`,
    ),
    check(
      'aircall_connections_credentials_enc_check',
      sql.raw(`"credentials_enc" ${SEALED} and length("credentials_enc") <= 8192`),
    ),
    // Weir's webhook always has its token; a token alone is a webhook the admin added (D-353).
    check(
      'aircall_connections_webhook_check',
      sql.raw(
        `("webhook_id" is null or ("webhook_id" ~ '^[A-Za-z0-9-]{1,64}$' and "webhook_token_enc" is not null)) and ("webhook_token_enc" is null or ("webhook_token_enc" ${SEALED} and length("webhook_token_enc") <= 8192))`,
      ),
    ),
    check(
      'aircall_connections_triggers_check',
      sql.raw(
        `cardinality("triggers") <= 5 and "triggers" <@ array[${quoted(AIRCALL_TRIGGER_VALUES)}]::text[]`,
      ),
    ),
    check('aircall_connections_status_check', sql`${t.status} in ('active', 'paused', 'failed')`),
    check('aircall_connections_last_error_check', sql`coalesce(length(${t.lastError}), 0) <= 300`),
    check(
      'aircall_connections_action_prefix_check',
      sql.raw(`"action_prefix" is null or "action_prefix" ~ '^[a-z][a-z0-9_]{1,30}$'`),
    ),
  ],
);

/**
 * Actions of an Aircall connection that an admin turned on at least once. RLS: rows of
 * `app.org_id` in `app.workspace_ids`.
 */
export const aircallActions = pgTable(
  'aircall_actions',
  {
    connectionId: text('connection_id').$type<AircallConnectionId>().notNull(),
    /** One of the built-in actions (`AIRCALL_ACTIONS`). */
    action: text('action').$type<(typeof AIRCALL_ACTION_VALUES)[number]>().notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    enabled: boolean('enabled').notNull().default(false),
    /** The connector contract; stays set when the action is turned off (deprecated, never deleted). */
    contractId: text('contract_id').$type<ContractId>(),
    /** The admin's tier; null means the action's own. */
    riskOverride: text('risk_override').$type<(typeof AIRCALL_ACTION_RISK_VALUES)[number]>(),
    /** Agents' calls wait for a person (a flow with an approval step) instead of running. */
    requireApproval: boolean('require_approval').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'aircall_actions_pkey', columns: [t.connectionId, t.action] }),
    idCheck('aircall_actions_connection_id_check', 'connection_id', 'acn'),
    idCheck('aircall_actions_org_id_check', 'org_id', 'org'),
    idCheck('aircall_actions_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('aircall_actions_contract_id_check', 'contract_id', 'ctr'),
    foreignKey({
      name: 'aircall_actions_connection_fk',
      columns: [t.connectionId, t.workspaceId],
      foreignColumns: [aircallConnections.id, aircallConnections.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'aircall_actions_contract_fk',
      columns: [t.contractId, t.workspaceId],
      foreignColumns: [contracts.id, contracts.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'aircall_actions_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // The engine finds an action by its contract.
    uniqueIndex('aircall_actions_contract_unique').on(t.contractId),
    index('aircall_actions_org_id_idx').on(t.orgId),
    check(
      'aircall_actions_action_check',
      sql.raw(`"action" in (${quoted(AIRCALL_ACTION_VALUES)})`),
    ),
    check(
      'aircall_actions_risk_override_check',
      sql`${t.riskOverride} is null or ${t.riskOverride} in ('low', 'medium', 'high')`,
    ),
    check('aircall_actions_enabled_check', sql`not ${t.enabled} or ${t.contractId} is not null`),
  ],
);
