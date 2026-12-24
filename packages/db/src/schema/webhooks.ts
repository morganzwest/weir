// Inbound webhooks and channel endpoints (SPEC §10 `webhooks`, FR-113, SEC-03, SEC-08, D-13, D-78,
// D-124). Row level security, grants, the updated_at trigger and the pre-authentication lookup are
// hand-written in the migration (migrations/0015_*.sql); see BUILD_PLAN §3.1.
//
// A webhook maps one signed endpoint (`/v1/hooks/{workspaceId}/{slug}`) to one event name. A row
// with `channel = 'webchat'` is a web chat channel endpoint (T3.10): its body is a guest message,
// its events are `guest.message.received` from source kind `channel`, and it may read back the
// replies of the conversations it started. The signing secret exists only inside `secret_enc`,
// sealed by @weir/vault for the purpose `webhook:<id>`.

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { EventId, OrgId, UserId, WebhookDeliveryId, WebhookId, WorkspaceId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations, workspaces } from './core';

export const WEBHOOK_CHANNEL_VALUES = ['webchat'] as const;
/** `disabled` is reversible (T7.7, D-165); `revoked` is deleted from the console's view, for good. */
export const WEBHOOK_STATUS_VALUES = ['active', 'disabled', 'revoked'] as const;

/** Workspace webhooks. RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const webhooks = pgTable(
  'webhooks',
  {
    id: text('id').$type<WebhookId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    name: text('name').notNull(),
    /** URL segment, unique per workspace (D-13). */
    slug: text('slug').notNull(),
    /** The one event name this endpoint publishes (FR-113). */
    eventName: text('event_name').notNull(),
    /** Null for a plain webhook (T7.7); `webchat` for a web chat channel endpoint (T3.10). */
    channel: text('channel').$type<(typeof WEBHOOK_CHANNEL_VALUES)[number]>(),
    /** The signing secret sealed by the vault (SEC-03). Never selected for display. */
    secretEnc: text('secret_enc').notNull(),
    status: text('status')
      .$type<(typeof WEBHOOK_STATUS_VALUES)[number]>()
      .notNull()
      .default('active'),
    /** Signed deliveries that reached the gateway (FR-113). */
    receivedCount: integer('received_count').notNull().default(0),
    lastReceivedAt: isoTimestamp('last_received_at'),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('webhooks_id_check', 'id', 'whk'),
    idCheck('webhooks_org_id_check', 'org_id', 'org'),
    idCheck('webhooks_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('webhooks_created_by_check', 'created_by', 'usr'),
    foreignKey({
      name: 'webhooks_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    // A revoked (deleted) endpoint frees its address (D-165).
    uniqueIndex('webhooks_workspace_slug_unique')
      .on(t.workspaceId, t.slug)
      .where(sql`${t.status} <> 'revoked'`),
    index('webhooks_org_id_idx').on(t.orgId),
    check('webhooks_name_check', sql`length(${t.name}) between 3 and 100`),
    check('webhooks_slug_check', sql.raw(`"slug" ~ '^[a-z0-9-]{3,40}$'`)),
    check(
      'webhooks_event_name_check',
      sql.raw(`"event_name" ~ '^[a-z0-9_]+(\\.[a-z0-9_]+)+$' and length("event_name") <= 200`),
    ),
    check('webhooks_channel_check', sql`${t.channel} is null or ${t.channel} in ('webchat')`),
    // A web chat channel only ever publishes guest messages (D-124).
    check(
      'webhooks_channel_event_check',
      sql`${t.channel} is null or ${t.eventName} = 'guest.message.received'`,
    ),
    check('webhooks_status_check', sql`${t.status} in ('active', 'disabled', 'revoked')`),
    check('webhooks_received_count_check', sql`${t.receivedCount} >= 0`),
    // Sealed text only (`cv<version>.`): a plaintext secret cannot be stored by mistake.
    check(
      'webhooks_secret_enc_check',
      sql.raw(`"secret_enc" ~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$' and length("secret_enc") <= 8192`),
    ),
  ],
);

export const WEBHOOK_DELIVERY_OUTCOME_VALUES = [
  'pending',
  'accepted',
  'blocked',
  'duplicate',
] as const;

/**
 * Signed deliveries of plain webhooks (T7.7, FR-113, D-165): the replay guard and the recent
 * deliveries list. One row per distinct signed request (`digest` = SHA-256 of `{t}.{raw body}`,
 * unique per endpoint), so the same signed request sent twice is answered from the first row and
 * never published again. Bodies are never stored: only their size and the event they became.
 * Rows older than seven days are pruned as new deliveries arrive. RLS: rows of `app.org_id` in
 * `app.workspace_ids`.
 */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: text('id').$type<WebhookDeliveryId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    webhookId: text('webhook_id')
      .$type<WebhookId>()
      .notNull()
      .references(() => webhooks.id, { onDelete: 'restrict' }),
    receivedAt: isoTimestamp('received_at').notNull(),
    /** The signature's `t`. */
    signedAt: isoTimestamp('signed_at').notNull(),
    /** Hex SHA-256 of `{t}.{raw body}`. */
    digest: text('digest').notNull(),
    bodyBytes: integer('body_bytes').notNull(),
    /** A console test delivery (D-40). */
    test: boolean('test').notNull().default(false),
    outcome: text('outcome')
      .$type<(typeof WEBHOOK_DELIVERY_OUTCOME_VALUES)[number]>()
      .notNull()
      .default('pending'),
    /** The event it became, or the original event of a duplicate. */
    eventId: text('event_id').$type<EventId>(),
  },
  (t) => [
    idCheck('webhook_deliveries_id_check', 'id', 'whd'),
    idCheck('webhook_deliveries_org_id_check', 'org_id', 'org'),
    idCheck('webhook_deliveries_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('webhook_deliveries_webhook_id_check', 'webhook_id', 'whk'),
    idCheck('webhook_deliveries_event_id_check', 'event_id', 'evt'),
    foreignKey({
      name: 'webhook_deliveries_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('restrict'),
    uniqueIndex('webhook_deliveries_digest_unique').on(t.webhookId, t.digest),
    index('webhook_deliveries_recent_idx').on(t.webhookId, t.receivedAt.desc()),
    index('webhook_deliveries_org_id_idx').on(t.orgId),
    check('webhook_deliveries_digest_check', sql.raw(`"digest" ~ '^[0-9a-f]{64}$'`)),
    check('webhook_deliveries_body_bytes_check', sql`${t.bodyBytes} >= 0`),
    check(
      'webhook_deliveries_outcome_check',
      sql`${t.outcome} in ('pending', 'accepted', 'blocked', 'duplicate')`,
    ),
  ],
);
