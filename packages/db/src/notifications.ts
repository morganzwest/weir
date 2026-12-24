// The notifier (SPEC FR-24, FR-83, FR-122; D-29, D-32, D-133, D-219, D-279 to D-282). Producers (the
// gateway for blocked events, the engine for failed runs, approvals needed and SLA breaches, core
// for approval decisions and delegations) report a notice inside their own transaction; the
// notifier resolves the recipients (active members of the organisation whose role receives that
// kind, or the one member a delegation names) and hands the same rows to every channel, in that
// transaction. For the approval kinds a recipient who is away adds their cover (D-280).
//
// Channels are pluggable: the in-app channel (the bell) is always first and stores one row per
// recipient, coalescing a repeat of an unread notice (D-133), then wakes the live streams of each
// recipient who got a new row. Later channels (Teams, D-219; email and browser alerts, D-281,
// D-282) receive the stored rows and the notice in the same transaction and must only enqueue
// their delivery (a job sent through JobQueue, so it commits with the notice); they never call the
// network from here, so a slow Teams or SMTP relay can never hold a publish or a run. A notice the
// bell coalesced is not new, so later channels skip it too.
//
// It lives in @weir/db because the gateway and the engine both raise notifications and neither
// may import @weir/core (D-45); the bell's read side is in packages/core.

import {
  isApprovalAlertKind,
  type NotificationContent,
  type NotificationNotice,
  notificationAudience,
  notificationContent,
  notificationIsExternal,
  QUEUE_NAMES,
  readAlertPreferences,
  workspaceChannel,
} from '@weir/schemas';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Tx } from './client';
import { type NotificationId, newId, type OrgId, type UserId, type WorkspaceId } from './ids';
import { type JobQueue, jobQueue } from './job-queue';
import {
  alertPreferences,
  memberCovers,
  members,
  type NotificationKindValue,
  notifications,
  notificationTargets,
  organisations,
  pushSubscriptions,
} from './schema';
import type { TenantCtx } from './tenant';

/** One notification for one recipient, as stored by the in-app channel. */
export interface RaisedNotification extends NotificationContent {
  id: NotificationId;
  orgId: OrgId;
  workspaceId: WorkspaceId;
  userId: UserId;
  createdAt: string;
}

/** What every channel after the bell learns about the notice (D-219). */
export interface NoticeContext {
  workspaceId: WorkspaceId;
  content: NotificationContent;
  /**
   * False when the bell coalesced the notice for every recipient (it is a repeat of one still
   * unread), so a channel outside Weir should not post it again. Always true for kinds the bell
   * does not show (approval decided).
   */
  fresh: boolean;
  /** Recipients whose bell row is new (none for kinds the bell does not show). */
  freshUserIds: readonly UserId[];
  /** False when the notice must stay inside Weir (a hand-off that does not use Teams, D-275). */
  external: boolean;
}

/**
 * A way to tell people (the bell, Teams). Called inside the producer's transaction with every
 * recipient's row; a throw rolls the producer back, so a channel only stores or enqueues, never
 * sends.
 */
export interface NotificationChannel {
  readonly name: string;
  deliver: (
    tx: Tx,
    tenant: TenantCtx,
    raised: readonly RaisedNotification[],
    context: NoticeContext,
  ) => Promise<void>;
}

export interface NotifyInput {
  workspaceId: WorkspaceId;
  /** The producer's clock (the engine's injected clock, the gateway's). */
  now: Date;
  notice: NotificationNotice;
}

/** What producers call. */
export interface Notifier {
  /** Raises `notice` for its recipients; returns the rows given to the channels (none for tests). */
  notify: (tx: Tx, tenant: TenantCtx, input: NotifyInput) => Promise<RaisedNotification[]>;
}

/** The wake-up payload of one member's bell (`notificationWakeOf` in @weir/schemas). */
export const notificationWake = (userId: string): string =>
  JSON.stringify({ t: 'notification', u: userId });

/** Wakes the live streams of `userIds` in `workspaceId` (on commit, like every NOTIFY). */
export async function wakeNotificationStreams(
  tx: Tx,
  workspaceId: WorkspaceId,
  userIds: readonly string[],
): Promise<void> {
  for (const userId of new Set(userIds)) {
    await tx.execute(
      sql`select pg_notify(${workspaceChannel(workspaceId)}, ${notificationWake(userId)})`,
    );
  }
}

/**
 * The bell. Stores one row per recipient; while a recipient still has an unread row with the
 * same dedupe key (the same approval, run, or block of one event name by one check) the insert
 * does nothing, so a retried producer or a flood of blocked events never floods the bell.
 */
export const inAppChannel: NotificationChannel = {
  name: 'in_app',
  async deliver(tx, _tenant, raised) {
    await storeInApp(tx, raised);
  },
};

/** Stores the bell rows; returns the recipients who got a new row. */
async function storeInApp(tx: Tx, raised: readonly RaisedNotification[]): Promise<UserId[]> {
  // One insert per recipient (a handful of members), so the row count says whether dedupe
  // suppressed it and only members who got a new row are woken. No RETURNING: the SELECT policy
  // shows a member only their own rows, so returning another member's row would be refused.
  const woken: UserId[] = [];
  for (const row of raised) {
    const result = await tx
      .insert(notifications)
      .values({
        id: row.id,
        orgId: row.orgId,
        workspaceId: row.workspaceId,
        userId: row.userId,
        // Bell kinds only: a kind with no bell recipients (approval decided) never reaches here.
        kind: row.kind as NotificationKindValue,
        title: row.title,
        body: row.body,
        href: row.href,
        subjectId: row.subjectId,
        dedupeKey: row.dedupeKey,
        createdAt: row.createdAt,
      })
      .onConflictDoNothing();
    if ((result.rowCount ?? 0) > 0) woken.push(row.userId);
  }
  const [first] = raised;
  if (first && woken.length > 0) await wakeNotificationStreams(tx, first.workspaceId, woken);
  return woken;
}

/**
 * Teams (D-219): one `notification.teams` job per active target of the workspace that hears this
 * kind, enqueued in the producer's transaction. The engine posts the card.
 */
export function teamsChannel(queue: JobQueue = jobQueue): NotificationChannel {
  return {
    name: 'teams',
    async deliver(tx, tenant, _raised, { workspaceId, content, fresh, external }) {
      if (!fresh || !external) return;
      const targets = await tx
        .select({ id: notificationTargets.id })
        .from(notificationTargets)
        .where(
          and(
            eq(notificationTargets.workspaceId, workspaceId),
            eq(notificationTargets.kind, 'teams'),
            eq(notificationTargets.status, 'active'),
            sql`${content.kind} = any(${notificationTargets.kinds})`,
          ),
        )
        .orderBy(asc(notificationTargets.id));
      for (const target of targets) {
        await queue.send(tx, QUEUE_NAMES.notificationTeams, {
          orgId: tenant.orgId,
          workspaceId,
          targetId: target.id,
          notice: {
            kind: content.kind,
            title: content.title,
            body: content.body,
            href: content.href,
          },
        });
      }
    },
  };
}

/**
 * Email and browser alerts (D-281, D-282): for the approval kinds, one `notification.email` job per
 * recipient with a new bell row who wants that kind by email, and one `notification.push` job per
 * device of each such recipient who wants it in the browser. Jobs carry IDs only; the engine reads
 * the rest when it sends.
 */
export function alertsChannel(queue: JobQueue = jobQueue): NotificationChannel {
  return {
    name: 'alerts',
    async deliver(tx, tenant, _raised, { workspaceId, content, freshUserIds }) {
      const kind = content.kind;
      if (!isApprovalAlertKind(kind) || freshUserIds.length === 0) return;
      const rows = await tx
        .select({
          userId: alertPreferences.userId,
          emailKinds: alertPreferences.emailKinds,
          pushKinds: alertPreferences.pushKinds,
        })
        .from(alertPreferences)
        .where(
          and(
            eq(alertPreferences.orgId, tenant.orgId),
            inArray(alertPreferences.userId, [...freshUserIds]),
          ),
        );
      const saved = new Map(rows.map((row) => [row.userId, row]));
      const base = { orgId: tenant.orgId, workspaceId, kind, approvalId: content.subjectId };
      const pushUsers: UserId[] = [];
      for (const userId of freshUserIds) {
        const wants = readAlertPreferences(saved.get(userId));
        if (wants.email.includes(kind)) {
          await queue.send(tx, QUEUE_NAMES.notificationEmail, { ...base, userId });
        }
        if (wants.push.includes(kind)) pushUsers.push(userId);
      }
      if (pushUsers.length === 0) return;
      const devices = await tx
        .select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId })
        .from(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.orgId, tenant.orgId),
            inArray(pushSubscriptions.userId, pushUsers),
          ),
        )
        .orderBy(asc(pushSubscriptions.userId), asc(pushSubscriptions.id));
      for (const device of devices) {
        await queue.send(tx, QUEUE_NAMES.notificationPush, {
          ...base,
          userId: device.userId,
          subscriptionId: device.id,
        });
      }
    },
  };
}

/** Roles that may decide approvals (SPEC §2.1): only they can be a cover (D-280). */
const COVER_ROLES = ['owner', 'admin', 'approver'];

/**
 * The covers of `userIds` who are active on the producer's `now`, as `[away member, cover]`
 * (D-280): the cover was not ended, the day in the organisation's time zone is within its dates,
 * and the cover is still an active member with a role that decides approvals.
 */
export async function activeCoversOf(
  tx: Tx,
  orgId: OrgId,
  userIds: readonly UserId[],
  now: Date,
): Promise<Array<{ userId: UserId; coverUserId: UserId }>> {
  if (userIds.length === 0) return [];
  const today = sql`((${now.toISOString()}::timestamptz) at time zone ${organisations.timeZone})::date`;
  return tx
    .select({ userId: memberCovers.userId, coverUserId: memberCovers.coverUserId })
    .from(memberCovers)
    .innerJoin(organisations, eq(organisations.id, memberCovers.orgId))
    .innerJoin(
      members,
      and(eq(members.orgId, memberCovers.orgId), eq(members.userId, memberCovers.coverUserId)),
    )
    .where(
      and(
        eq(memberCovers.orgId, orgId),
        inArray(memberCovers.userId, [...userIds]),
        isNull(memberCovers.endedAt),
        sql`${memberCovers.startsOn} <= ${today}`,
        sql`${memberCovers.endsOn} >= ${today}`,
        eq(members.status, 'active'),
        inArray(members.role, COVER_ROLES),
      ),
    )
    .orderBy(asc(memberCovers.userId));
}

/** Active members of the tenant's organisation among `userIds`, in a stable order. */
async function activeMembersAmong(
  tx: Tx,
  orgId: OrgId,
  userIds: readonly string[],
): Promise<UserId[]> {
  if (userIds.length === 0) return [];
  const rows = await tx
    .select({ userId: members.userId })
    .from(members)
    .where(
      and(
        eq(members.orgId, orgId),
        eq(members.status, 'active'),
        inArray(members.userId, [...userIds] as UserId[]),
      ),
    )
    .orderBy(asc(members.userId));
  return rows.map((row) => row.userId);
}

/** Active members of the tenant's organisation with one of `roles`, in a stable order. */
async function recipientsOf(tx: Tx, orgId: OrgId, roles: readonly string[]): Promise<UserId[]> {
  const rows = await tx
    .select({ userId: members.userId })
    .from(members)
    .where(
      and(
        eq(members.orgId, orgId),
        eq(members.status, 'active'),
        inArray(members.role, [...roles]),
      ),
    )
    .orderBy(asc(members.userId));
  return rows.map((row) => row.userId);
}

/** A notifier with the in-app channel first, then `channels` (D-133, D-219). */
export function createNotifier(channels: readonly NotificationChannel[] = []): Notifier {
  return {
    async notify(tx, tenant, { workspaceId, now, notice }) {
      // D-32: test runs and test events raise no notifications.
      if (notice.test) return [];
      if (!tenant.workspaceIds.includes(workspaceId)) {
        throw new Error('A notification must be raised inside its own workspace.');
      }
      const audience = notificationAudience(notice);
      let recipients: UserId[] = [];
      if (audience.kind === 'roles')
        recipients = await recipientsOf(tx, tenant.orgId, audience.roles);
      if (audience.kind === 'members') {
        recipients = await activeMembersAmong(tx, tenant.orgId, audience.userIds);
      }
      // A bell kind with nobody to tell raises nothing; a kind the bell never shows still goes to
      // the other channels.
      if (audience.kind !== 'none' && recipients.length === 0) return [];
      // D-280: an away recipient's cover hears the approval kinds too (once, no chains).
      if (isApprovalAlertKind(notice.kind)) {
        const covers = await activeCoversOf(tx, tenant.orgId, recipients, now);
        const all = new Set(recipients);
        for (const { coverUserId } of covers) all.add(coverUserId);
        recipients = [...all].sort();
      }
      const content = notificationContent(notice);
      const createdAt = now.toISOString();
      const raised = recipients.map(
        (userId): RaisedNotification => ({
          ...content,
          id: newId('ntf'),
          orgId: tenant.orgId,
          workspaceId,
          userId,
          createdAt,
        }),
      );
      const freshUserIds = await storeInApp(tx, raised);
      const context: NoticeContext = {
        workspaceId,
        content,
        fresh: audience.kind === 'none' || freshUserIds.length > 0,
        freshUserIds,
        external: notificationIsExternal(notice),
      };
      for (const channel of channels) await channel.deliver(tx, tenant, raised, context);
      return raised;
    },
  };
}

/** The default notifier: the bell, then Teams channels (D-219), then personal alerts (D-281). */
export const defaultNotifier: Notifier = createNotifier([teamsChannel(), alertsChannel()]);
