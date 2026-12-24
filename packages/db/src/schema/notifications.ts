// Notifications (SPEC FR-24, FR-83, FR-122, §10 `notifications`; D-29, D-133): one row per
// recipient, raised by the notifier (../notifications.ts) inside the transaction of what happened.
// Row level security, grants and the per-user policies are hand-written in the migration
// (migrations/0020_notifications.sql).
//
// RLS: a row is visible and updatable only to its own member (`app.user_id`) inside the tenant
// (`app.org_id`, `app.workspace_ids`); producers (the engine, the gateway under any source) insert
// for the recipients of their tenant. Only `read_at` ever changes.

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type { NotificationId, OrgId, UserId, WorkspaceId } from '../ids';
import { typeIdCheck as idCheck, isoTimestamp } from './columns';
import { members, organisations, workspaces } from './core';

/** D-133 kinds (packages/schemas `NOTIFICATION_KINDS`), and D-284 spend alerts. */
export const NOTIFICATION_KIND_VALUES = [
  'approval_needed',
  'run_failed',
  'event_blocked',
  'approval_sla_breached',
  // D-279: an approval delegated to one member.
  'approval_delegated',
  // D-284: a spend alert rule reached its amount or budget share.
  'spend_alert',
  // D-275: a conversation or run handed to people.
  'handoff_requested',
] as const;
export type NotificationKindValue = (typeof NOTIFICATION_KIND_VALUES)[number];

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** One notification for one member in one workspace (D-29). */
export const notifications = pgTable(
  'notifications',
  {
    id: text('id').$type<NotificationId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    /** The recipient: an active member of the organisation when it was raised. */
    userId: text('user_id').$type<UserId>().notNull(),
    kind: text('kind').$type<NotificationKindValue>().notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    /** Relative to `/{org}/{ws}/` (packages/schemas `NOTIFICATION_HREF_PATTERN`). */
    href: text('href').notNull(),
    /** The approval, run, event or spend alert rule it is about. */
    subjectId: text('subject_id').notNull(),
    /** Coalesces repeats: one unread row per member and key (D-133). */
    dedupeKey: text('dedupe_key').notNull(),
    createdAt: isoTimestamp('created_at').notNull().default(sql`now()`),
    readAt: isoTimestamp('read_at'),
  },
  (t) => [
    idCheck('notifications_id_check', 'id', 'ntf'),
    idCheck('notifications_org_id_check', 'org_id', 'org'),
    idCheck('notifications_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('notifications_user_id_check', 'user_id', 'usr'),
    // The workspace must be the organisation's.
    foreignKey({
      name: 'notifications_workspace_fk',
      columns: [t.workspaceId, t.orgId],
      foreignColumns: [workspaces.id, workspaces.orgId],
    }).onDelete('cascade'),
    // The recipient must be a member of the organisation; leaving it removes their notifications.
    foreignKey({
      name: 'notifications_member_fk',
      columns: [t.orgId, t.userId],
      foreignColumns: [members.orgId, members.userId],
    }).onDelete('cascade'),
    check('notifications_kind_check', sql.raw(`"kind" in (${list(NOTIFICATION_KIND_VALUES)})`)),
    check('notifications_title_check', sql`length(${t.title}) between 1 and 200`),
    check('notifications_body_check', sql`length(${t.body}) <= 500`),
    check(
      'notifications_href_check',
      sql`${t.href} ~ '^(approvals\\?approval=apr_|runs/run_|events\\?event=evt_|settings/billing\\?alert=spa_|handoffs\\?handoff=hof_)[0-7][0-9a-hjkmnp-tv-z]{25}$'`,
    ),
    check('notifications_subject_check', sql`length(${t.subjectId}) between 1 and 64`),
    check('notifications_dedupe_key_check', sql`length(${t.dedupeKey}) between 1 and 300`),
    index('notifications_org_id_idx').on(t.orgId),
    // The bell: a member's newest in a workspace (D-133 refines D-29's index; the unread count
    // reads the partial unique index below).
    index('notifications_bell_idx').on(t.workspaceId, t.userId, t.createdAt.desc(), t.id.desc()),
    index('notifications_user_idx').on(t.userId),
    // D-133: at most one unread notification per member, workspace and key.
    uniqueIndex('notifications_unread_unique')
      .on(t.workspaceId, t.userId, t.dedupeKey)
      .where(sql`${t.readAt} is null`),
    // T6.3 retention sweeps by age.
    index('notifications_created_at_idx').on(t.createdAt),
    // DSAR (T6.2): the notifications about a subject's runs, approvals and events.
    index('notifications_subject_idx').on(t.workspaceId, t.subjectId),
  ],
);
