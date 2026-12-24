// Stripe (D-350). Row level security, grants, the updated_at triggers and
// stripe_webhook_tenant() are hand-written in the migration (migrations/0070_*.sql); see
// BUILD_PLAN §3.1.
//
// - `stripe_connections`: a Stripe account a workspace connected with a restricted key. The key
//   exists only inside `key_enc`, sealed by @weir/vault for `stripe-key:<id>`; its last four
//   characters are kept in clear to tell keys apart. The webhook endpoint in the account signs
//   its calls with a secret sealed in `webhook_secret_enc` (`stripe-webhook:<id>`): Weir's own
//   (`endpoint_id` set), or one the admin added in Stripe (`endpoint_id` null, D-353). `events`
//   are the Weir events the connection publishes.
// - `stripe_actions`: the built-in actions an admin turned on for a connection. Each one that is
//   on has a connector contract, like a HubSpot CRM action (`hubspot_actions`, D-243).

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
import type { ContractId, OrgId, StripeConnectionId, UserId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { contracts } from './contracts';
import { organisations, workspaces } from './core';

export const STRIPE_STATUS_VALUES = ['active', 'paused', 'failed'] as const;
export const STRIPE_MODE_VALUES = ['test', 'live'] as const;
export const STRIPE_EVENT_VALUES = [
  'stripe.checkout.completed',
  'stripe.payment.succeeded',
  'stripe.payment.failed',
  'stripe.invoice.paid',
  'stripe.invoice.overdue',
  'stripe.refund.created',
  'stripe.dispute.opened',
] as const;
export const STRIPE_ACTION_VALUES = [
  'find_customer',
  'get_payment',
  'create_payment_link',
  'create_invoice',
  'refund_payment',
] as const;
export const STRIPE_ACTION_RISK_VALUES = ['low', 'medium', 'high'] as const;

const SEALED = `~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$'`;
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Stripe accounts of a workspace. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const stripeConnections = pgTable(
  'stripe_connections',
  {
    id: text('id').$type<StripeConnectionId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    /** Test or live, read from the key's prefix. Fixed at creation. */
    mode: text('mode').$type<(typeof STRIPE_MODE_VALUES)[number]>().notNull(),
    /** Stripe's account ID when the key may read it. */
    accountId: text('account_id'),
    /** The restricted key sealed for `stripe-key:<id>`. Never selected for display. */
    keyEnc: text('key_enc').notNull(),
    /** The key's last four characters, for display. */
    keyHint: text('key_hint').notNull(),
    /** Weir events the endpoint is subscribed for (`STRIPE_WEIR_EVENTS`). */
    events: text('events').array().notNull(),
    status: text('status')
      .$type<(typeof STRIPE_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    /**
     * Weir's webhook endpoint in the account (`we_…`); null when the admin set the endpoint up in
     * Stripe themselves, or has not yet (D-353).
     */
    endpointId: text('endpoint_id'),
    /**
     * The endpoint's signing secret sealed for `stripe-webhook:<id>`, whether Weir or the admin made
     * the endpoint; null until there is one. Never selected for display.
     */
    webhookSecretEnc: text('webhook_secret_enc'),
    /** Names the connection's action contracts (`<prefix>.<action>`); fixed once set. */
    actionPrefix: text('action_prefix'),
    lastEventAt: isoTimestamp('last_event_at'),
    /** Fixed copy of the last failure (never Stripe's words). */
    lastError: text('last_error'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('stripe_connections_id_check', 'id', 'stc'),
    idCheck('stripe_connections_org_id_check', 'org_id', 'org'),
    idCheck('stripe_connections_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('stripe_connections_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'stripe_connections_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // stripe_actions reference a connection within its workspace.
    unique('stripe_connections_id_workspace_id_unique').on(t.id, t.workspaceId),
    uniqueIndex('stripe_connections_workspace_account_unique').on(t.workspaceId, t.accountId),
    uniqueIndex('stripe_connections_workspace_action_prefix_unique').on(
      t.workspaceId,
      t.actionPrefix,
    ),
    index('stripe_connections_org_id_idx').on(t.orgId),
    check('stripe_connections_name_check', sql`length(${t.name}) between 3 and 100`),
    check('stripe_connections_mode_check', sql`${t.mode} in ('test', 'live')`),
    check(
      'stripe_connections_account_id_check',
      sql.raw(`"account_id" is null or "account_id" ~ '^acct_[A-Za-z0-9]{1,250}$'`),
    ),
    check(
      'stripe_connections_key_enc_check',
      sql.raw(`"key_enc" ${SEALED} and length("key_enc") <= 8192`),
    ),
    check('stripe_connections_key_hint_check', sql.raw(`"key_hint" ~ '^[A-Za-z0-9]{4}$'`)),
    check(
      'stripe_connections_events_check',
      sql.raw(
        `cardinality("events") between 1 and ${STRIPE_EVENT_VALUES.length} and "events" <@ array[${list(STRIPE_EVENT_VALUES)}]::text[]`,
      ),
    ),
    check('stripe_connections_status_check', sql`${t.status} in ('active', 'paused', 'failed')`),
    check(
      'stripe_connections_endpoint_id_check',
      sql.raw(`"endpoint_id" is null or "endpoint_id" ~ '^we_[A-Za-z0-9]{1,250}$'`),
    ),
    check(
      'stripe_connections_webhook_secret_check',
      sql.raw(
        `"webhook_secret_enc" is null or ("webhook_secret_enc" ${SEALED} and length("webhook_secret_enc") <= 8192)`,
      ),
    ),
    // Weir's endpoint always has its secret.
    check(
      'stripe_connections_endpoint_secret_check',
      sql.raw(`"endpoint_id" is null or "webhook_secret_enc" is not null`),
    ),
    check(
      'stripe_connections_action_prefix_check',
      sql.raw(`"action_prefix" is null or "action_prefix" ~ '^[a-z][a-z0-9_]{1,30}$'`),
    ),
    check('stripe_connections_last_error_check', sql`coalesce(length(${t.lastError}), 0) <= 300`),
  ],
);

/**
 * Built-in actions of a Stripe connection that an admin turned on at least once. RLS: rows of
 * `app.org_id` in `app.workspace_ids`.
 */
export const stripeActions = pgTable(
  'stripe_actions',
  {
    connectionId: text('connection_id').$type<StripeConnectionId>().notNull(),
    /** One of the built-in actions (`STRIPE_ACTIONS`). */
    action: text('action').$type<(typeof STRIPE_ACTION_VALUES)[number]>().notNull(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    enabled: boolean('enabled').notNull().default(false),
    /** The connector contract; stays set when the action is turned off (deprecated, never deleted). */
    contractId: text('contract_id').$type<ContractId>(),
    /** The admin's tier; null means the action's own. */
    riskOverride: text('risk_override').$type<(typeof STRIPE_ACTION_RISK_VALUES)[number]>(),
    /** Agents' calls wait for a person instead of running. */
    requireApproval: boolean('require_approval').notNull().default(false),
    ...timestamps(),
  },
  (t) => [
    primaryKey({ name: 'stripe_actions_pkey', columns: [t.connectionId, t.action] }),
    idCheck('stripe_actions_connection_id_check', 'connection_id', 'stc'),
    idCheck('stripe_actions_org_id_check', 'org_id', 'org'),
    idCheck('stripe_actions_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('stripe_actions_contract_id_check', 'contract_id', 'ctr'),
    foreignKey({
      name: 'stripe_actions_connection_fk',
      columns: [t.connectionId, t.workspaceId],
      foreignColumns: [stripeConnections.id, stripeConnections.workspaceId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'stripe_actions_contract_fk',
      columns: [t.contractId, t.workspaceId],
      foreignColumns: [contracts.id, contracts.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'stripe_actions_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // The engine finds an action by its contract.
    uniqueIndex('stripe_actions_contract_unique').on(t.contractId),
    index('stripe_actions_org_id_idx').on(t.orgId),
    check('stripe_actions_action_check', sql.raw(`"action" in (${list(STRIPE_ACTION_VALUES)})`)),
    check(
      'stripe_actions_risk_override_check',
      sql`${t.riskOverride} is null or ${t.riskOverride} in ('low', 'medium', 'high')`,
    ),
    check('stripe_actions_enabled_check', sql`not ${t.enabled} or ${t.contractId} is not null`),
  ],
);
