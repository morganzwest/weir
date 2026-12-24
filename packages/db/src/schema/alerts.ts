// Personal approval alerts and out-of-office cover (D-280, D-281, D-282). Row level security,
// grants, the updated_at triggers and the per-member write policies are hand-written in the
// migration (migrations/0052_approval_alerts.sql); see BUILD_PLAN §3.1.
//
// - `member_covers`: a member's away dates and the member who covers for them. Dates are calendar
//   days in the organisation's time zone, both included. At most one open (not ended) cover per
//   member; saving again replaces it.
// - `alert_preferences`: which approval alerts a member wants by email and in the browser. No row
//   means the defaults (`DEFAULT_ALERT_PREFERENCES` in @weir/schemas).
// - `push_subscriptions`: one browser (Web Push) subscription per member and device. The endpoint
//   and keys exist only inside `subscription_enc`, sealed by @weir/vault for the purpose
//   `push-subscription:<id>`; the endpoint's SHA-256 finds a device again and its host is shown.

import { sql } from 'drizzle-orm';
import { check, date, foreignKey, index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { AlertPreferenceId, MemberCoverId, OrgId, PushSubscriptionId, UserId } from '../ids';
import { users } from './auth';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { members, organisations } from './core';

/** The kinds a person may be alerted about (`APPROVAL_ALERT_KINDS` in @weir/schemas). */
const ALERT_KINDS = `array['approval_needed', 'approval_sla_breached', 'approval_delegated']::text[]`;

/** Away dates and a cover (D-280). RLS: rows of `app.org_id`. */
export const memberCovers = pgTable(
  'member_covers',
  {
    id: text('id').$type<MemberCoverId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    /** The member who is away. */
    userId: text('user_id').$type<UserId>().notNull(),
    /** The member who covers for them. */
    coverUserId: text('cover_user_id').$type<UserId>().notNull(),
    /** First day away, in the organisation's time zone. */
    startsOn: date('starts_on', { mode: 'string' }).notNull(),
    /** Last day away (included). */
    endsOn: date('ends_on', { mode: 'string' }).notNull(),
    /** Set when the member or an admin ends the cover early. */
    endedAt: isoTimestamp('ended_at'),
    endedBy: text('ended_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    createdBy: text('created_by')
      .$type<UserId>()
      .references(() => users.id, { onDelete: 'set null' }),
    ...timestamps(),
  },
  (t) => [
    idCheck('member_covers_id_check', 'id', 'cov'),
    idCheck('member_covers_org_id_check', 'org_id', 'org'),
    idCheck('member_covers_user_id_check', 'user_id', 'usr'),
    idCheck('member_covers_cover_user_id_check', 'cover_user_id', 'usr'),
    idCheck('member_covers_ended_by_check', 'ended_by', 'usr'),
    idCheck('member_covers_created_by_check', 'created_by', 'usr'),
    // Both people must be members of the organisation; leaving it removes the cover.
    foreignKey({
      name: 'member_covers_member_fk',
      columns: [t.orgId, t.userId],
      foreignColumns: [members.orgId, members.userId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'member_covers_cover_fk',
      columns: [t.orgId, t.coverUserId],
      foreignColumns: [members.orgId, members.userId],
    }).onDelete('cascade'),
    check('member_covers_self_check', sql`${t.userId} <> ${t.coverUserId}`),
    check(
      'member_covers_dates_check',
      sql`${t.endsOn} >= ${t.startsOn} and ${t.endsOn} - ${t.startsOn} < 365`,
    ),
    check('member_covers_ended_check', sql`${t.endedBy} is null or ${t.endedAt} is not null`),
    // One open cover per member.
    uniqueIndex('member_covers_open_unique').on(t.orgId, t.userId).where(sql`${t.endedAt} is null`),
    // The notifier and the decision check: the open covers of some members.
    index('member_covers_cover_idx').on(t.orgId, t.coverUserId),
    index('member_covers_user_id_idx').on(t.userId),
  ],
);

/** A member's alert choices in one organisation (D-281). RLS: rows of `app.org_id`. */
export const alertPreferences = pgTable(
  'alert_preferences',
  {
    id: text('id').$type<AlertPreferenceId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    userId: text('user_id').$type<UserId>().notNull(),
    /** Kinds sent by email. */
    emailKinds: text('email_kinds').array().notNull().default(sql`'{}'::text[]`),
    /** Kinds sent to the member's browsers. */
    pushKinds: text('push_kinds').array().notNull().default(sql`'{}'::text[]`),
    ...timestamps(),
  },
  (t) => [
    idCheck('alert_preferences_id_check', 'id', 'alp'),
    idCheck('alert_preferences_org_id_check', 'org_id', 'org'),
    idCheck('alert_preferences_user_id_check', 'user_id', 'usr'),
    foreignKey({
      name: 'alert_preferences_member_fk',
      columns: [t.orgId, t.userId],
      foreignColumns: [members.orgId, members.userId],
    }).onDelete('cascade'),
    uniqueIndex('alert_preferences_member_unique').on(t.orgId, t.userId),
    index('alert_preferences_user_id_idx').on(t.userId),
    check('alert_preferences_email_kinds_check', sql.raw(`"email_kinds" <@ ${ALERT_KINDS}`)),
    check('alert_preferences_push_kinds_check', sql.raw(`"push_kinds" <@ ${ALERT_KINDS}`)),
  ],
);

/** One browser a member turned alerts on in (D-282). RLS: rows of `app.org_id`. */
export const pushSubscriptions = pgTable(
  'push_subscriptions',
  {
    id: text('id').$type<PushSubscriptionId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    userId: text('user_id').$type<UserId>().notNull(),
    /** sha256 hex of the endpoint: finds the device again without opening every row. */
    endpointHash: text('endpoint_hash').notNull(),
    /** The push service's host, for display (`fcm.googleapis.com`). */
    endpointHost: text('endpoint_host').notNull(),
    /** `{ endpoint, p256dh, auth }` sealed by the vault. Never selected for display. */
    subscriptionEnc: text('subscription_enc').notNull(),
    deviceLabel: text('device_label').notNull(),
    lastDeliveredAt: isoTimestamp('last_delivered_at'),
    /** Fixed copy of the last failure. */
    lastError: text('last_error'),
    ...timestamps(),
  },
  (t) => [
    idCheck('push_subscriptions_id_check', 'id', 'psh'),
    idCheck('push_subscriptions_org_id_check', 'org_id', 'org'),
    idCheck('push_subscriptions_user_id_check', 'user_id', 'usr'),
    foreignKey({
      name: 'push_subscriptions_member_fk',
      columns: [t.orgId, t.userId],
      foreignColumns: [members.orgId, members.userId],
    }).onDelete('cascade'),
    uniqueIndex('push_subscriptions_device_unique').on(t.orgId, t.userId, t.endpointHash),
    index('push_subscriptions_user_id_idx').on(t.userId),
    check('push_subscriptions_endpoint_hash_check', sql.raw(`"endpoint_hash" ~ '^[0-9a-f]{64}$'`)),
    check(
      'push_subscriptions_endpoint_host_check',
      sql.raw(`"endpoint_host" ~ '^[a-z0-9.-]{3,253}$'`),
    ),
    check(
      'push_subscriptions_subscription_enc_check',
      sql.raw(
        `"subscription_enc" ~ '^cv[0-9]+\\.[A-Za-z0-9_-]+$' and length("subscription_enc") <= 16384`,
      ),
    ),
    check('push_subscriptions_device_label_check', sql`length(${t.deviceLabel}) between 1 and 100`),
    check('push_subscriptions_last_error_check', sql`coalesce(length(${t.lastError}), 0) <= 300`),
  ],
);
