// The notifications bell (SPEC FR-122, prototype shell §3.7; D-29, D-133): the signed-in member's
// newest notifications in the current workspace, the unread count, and marking one or all read.
// Producers live below core (@weir/db's notifier, called by the gateway and the engine); this
// is the read side. RLS already limits rows to the member (`app.user_id`); every query also names
// the member and the workspace, so a context without a user reads and changes nothing.

import {
  isId,
  type NotificationId,
  notifications,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  wakeNotificationStreams,
  withTenant,
} from '@weir/db';
import {
  isNotificationHref,
  markNotificationReadSchema,
  NOTIFICATION_LIMITS,
  NotFound,
  type NotificationItem,
  type NotificationMenu,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, count, desc, eq, isNull } from 'drizzle-orm';

/** Who reads the bell: a member's console context. Every role has one (D-133). */
export interface NotificationReader {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
}

function scope(reader: NotificationReader): { workspaceId: WorkspaceId; userId: UserId } {
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  const userId = reader.tenant.userId;
  // Only a signed-in member has notifications (API keys and the engine have none).
  if (!userId || !isId('usr', userId)) throw new NotFound('Notifications not found.');
  return { workspaceId, userId };
}

const attributes = (reader: NotificationReader) => ({
  orgId: reader.tenant.orgId,
  workspaceId: reader.workspace.id,
});

/** The newest notifications of the member in this workspace (12) and how many are unread. */
export async function getNotificationMenu(reader: NotificationReader): Promise<NotificationMenu> {
  const { workspaceId, userId } = scope(reader);
  return span('notifications.menu', attributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const mine = and(
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.userId, userId),
      );
      const rows = await tx
        .select({
          id: notifications.id,
          kind: notifications.kind,
          title: notifications.title,
          body: notifications.body,
          href: notifications.href,
          createdAt: notifications.createdAt,
          readAt: notifications.readAt,
        })
        .from(notifications)
        .where(mine)
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(NOTIFICATION_LIMITS.menuMax);
      const [unread] = await tx
        .select({ n: count() })
        .from(notifications)
        .where(and(mine, isNull(notifications.readAt)));
      const items: NotificationItem[] = rows
        // Stored links are checked by the database; never follow anything else.
        .filter((row) => isNotificationHref(row.href))
        .map((row) => ({ ...row }));
      return { items, unread: unread?.n ?? 0 };
    }),
  );
}

async function markRead(
  tx: Tx,
  where: ReturnType<typeof and>,
  workspaceId: WorkspaceId,
  userId: UserId,
  now: Date,
): Promise<number> {
  const updated = await tx
    .update(notifications)
    .set({ readAt: now.toISOString() })
    .where(and(where, isNull(notifications.readAt)))
    .returning({ id: notifications.id });
  // The member's other tabs refresh their bell (D-133).
  if (updated.length > 0) await wakeNotificationStreams(tx, workspaceId, [userId]);
  return updated.length;
}

/**
 * Marks one of the member's notifications read (selecting it in the bell). Reading one that is
 * already read changes nothing; someone else's, or an unknown ID, is NotFound.
 */
export async function markNotificationRead(
  reader: NotificationReader,
  input: unknown,
  now: Date = new Date(),
): Promise<void> {
  const { workspaceId, userId } = scope(reader);
  const parsed = markNotificationReadSchema.safeParse(input);
  if (!parsed.success) throw new ValidationFailed('Choose a notification.');
  const id = parsed.data.id as NotificationId;
  await span('notifications.mark_read', attributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const mine = and(
        eq(notifications.id, id),
        eq(notifications.workspaceId, workspaceId),
        eq(notifications.userId, userId),
      );
      const [row] = await tx.select({ id: notifications.id }).from(notifications).where(mine);
      if (!row) throw new NotFound('Notification not found.');
      await markRead(tx, mine, workspaceId, userId, now);
    }),
  );
}

/** "Mark all read": the member's unread notifications of this workspace only (D-29). */
export async function markAllNotificationsRead(
  reader: NotificationReader,
  now: Date = new Date(),
): Promise<{ marked: number }> {
  const { workspaceId, userId } = scope(reader);
  return span('notifications.mark_all_read', attributes(reader), () =>
    withTenant(reader.tenant, async (tx) => ({
      marked: await markRead(
        tx,
        and(eq(notifications.workspaceId, workspaceId), eq(notifications.userId, userId)),
        workspaceId,
        userId,
        now,
      ),
    })),
  );
}
