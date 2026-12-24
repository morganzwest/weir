'use server';

// Notifications bell server actions (T4.5, SPEC FR-122, CONVENTIONS §8, D-133). Each re-reads the
// tenant context from the session (D-88), validates its input with zod and calls a core service,
// which reads and changes only the signed-in member's own notifications in this workspace. Domain
// errors become `{ ok: false, error }`; nothing else about them reaches the browser.

import { getNotificationMenu, markAllNotificationsRead, markNotificationRead } from '@weir/core';
import { isWeirError, NOTIFICATION_COPY, type NotificationMenu } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type NotificationsActionResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: 'not_found' | 'invalid' | 'failed'; error: string };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'notifications-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  failure: string,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<NotificationsActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  // Redirects to sign-in or answers 404 like the page itself (D-88).
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (isWeirError(error)) {
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'validation_failed')
        return { ok: false, code: 'invalid', error: error.detail };
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'notifications action failed',
    );
    return { ok: false, code: 'failed', error: failure };
  }
}

/** The bell: the member's newest notifications in this workspace and the unread count. */
export async function loadNotificationsAction(
  params: TenantParams,
): Promise<NotificationsActionResult<NotificationMenu>> {
  return run('menu', params, NOTIFICATION_COPY.loadFailed, (ctx) => getNotificationMenu(ctx));
}

/** Marks one notification read (selecting it in the bell). */
export async function markNotificationReadAction(
  params: TenantParams,
  input: unknown,
): Promise<NotificationsActionResult<null>> {
  return run('mark_read', params, NOTIFICATION_COPY.markFailed, async (ctx) => {
    await markNotificationRead(ctx, input);
    return null;
  });
}

/** "Mark all read" for this member and workspace. */
export async function markAllNotificationsReadAction(
  params: TenantParams,
): Promise<NotificationsActionResult<{ marked: number }>> {
  return run('mark_all_read', params, NOTIFICATION_COPY.markFailed, (ctx) =>
    markAllNotificationsRead(ctx),
  );
}
