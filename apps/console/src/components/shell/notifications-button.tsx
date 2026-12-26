'use client';

// Notifications bell (T4.5, FR-122, prototype shell §3.7, D-29, D-133). The signed-in member's
// newest twelve notifications in this workspace, an unread dot and "Notifications, {n} unread",
// "Mark all read" when anything is unread, and a deep link per item that also marks it read. Kept
// live by the `notifications` topic: the SSE hub wakes only this member's streams, and every
// touch, gap or reset refetches the menu (one small query). D-354: it sits on the section rail on
// desktop (`variant="rail"`) and in the top bar at 900 px and below; the unread dot is Lime on the
// rail and the primary colour in the bar, not red, which means "failed" elsewhere.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  isNotificationHref,
  NOTIFICATION_COPY,
  type NotificationItem,
  type NotificationKind,
  type NotificationMenu,
  notificationAge,
} from '@weir/schemas';
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  toast,
} from '@weir/ui';
import {
  Bell,
  CircleCheck,
  CircleX,
  ClockAlert,
  Forward,
  Headset,
  type LucideIcon,
  ShieldAlert,
  UserCheck,
  Wallet,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  loadNotificationsAction,
  markAllNotificationsReadAction,
  markNotificationReadAction,
} from '../../actions/notifications';
import { useNow } from '../../lib/runs/use-now';
import { liveQueryKey, useLiveTopic } from '../live/live-provider';
import { useLandmarkContainer } from './landmark-container';
import { railButtonClass } from './rail-button';

/** Icon and status colour by kind (prototype icons; status tokens, CONVENTIONS §10.1). */
const KIND_ICON: Readonly<Record<NotificationKind, { icon: LucideIcon; tone: string }>> = {
  approval_needed: { icon: UserCheck, tone: 'text-warning' },
  approval_sla_breached: { icon: ClockAlert, tone: 'text-danger' },
  run_failed: { icon: CircleX, tone: 'text-danger' },
  event_blocked: { icon: ShieldAlert, tone: 'text-danger' },
  // D-219: told to external channels (Teams) only, so the bell has no rows of this kind.
  approval_decided: { icon: CircleCheck, tone: 'text-success' },
  // D-279: an approval handed to this member.
  approval_delegated: { icon: Forward, tone: 'text-approval' },
  // D-284: a spend alert rule reached its amount or budget share.
  spend_alert: { icon: Wallet, tone: 'text-warning' },
  // D-276: a conversation handed to a person (Ember, like an approval waiting).
  handoff_requested: { icon: Headset, tone: 'text-approval' },
};

const EMPTY: NotificationMenu = { items: [], unread: 0 };

export function NotificationsButton({
  orgSlug,
  workspaceId,
  initialMenu,
  variant = 'bar',
}: {
  /** `rail`: Fog on Carbon at the foot of the section rail; `bar`: a ghost button in the top bar. */
  variant?: 'bar' | 'rail';
  orgSlug: string;
  workspaceId: string;
  /** From the layout, so the dot and the button's name are right on first paint. */
  initialMenu?: NotificationMenu | undefined;
}) {
  const params = { org: orgSlug, ws: workspaceId };
  const base = `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceId)}`;
  const router = useRouter();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const landmark = useLandmarkContainer();
  const key = liveQueryKey(workspaceId, 'notifications', 'menu');
  useLiveTopic('notifications');
  const menu = useQuery({
    queryKey: key,
    queryFn: async (): Promise<NotificationMenu> => {
      const result = await loadNotificationsAction(params);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    ...(initialMenu ? { initialData: initialMenu } : {}),
  });
  // Relative times move on while the menu is open.
  const now = useNow(open, 15_000);
  const data = menu.data ?? EMPTY;
  const unread = data.unread;

  /** Optimistic: the item reads as read at once; the refetch confirms it. */
  const patch = (update: (current: NotificationMenu) => NotificationMenu) =>
    client.setQueryData<NotificationMenu>(key, (current) => update(current ?? EMPTY));

  const openItem = (item: NotificationItem) => {
    if (item.readAt === null) {
      const readAt = new Date().toISOString();
      patch((current) => ({
        items: current.items.map((i) => (i.id === item.id ? { ...i, readAt } : i)),
        unread: Math.max(0, current.unread - 1),
      }));
      void markNotificationReadAction(params, { id: item.id }).then((result) => {
        if (!result.ok && result.code === 'failed') toast.error(result.error);
        void client.invalidateQueries({ queryKey: key });
      });
    }
    // Only the three stored link shapes are ever followed (D-133).
    if (isNotificationHref(item.href)) router.push(`${base}/${item.href}`);
  };

  const markAll = () => {
    const readAt = new Date().toISOString();
    patch((current) => ({
      items: current.items.map((i) => (i.readAt === null ? { ...i, readAt } : i)),
      unread: 0,
    }));
    void markAllNotificationsReadAction(params).then((result) => {
      if (result.ok) toast.success(NOTIFICATION_COPY.allRead);
      else toast.error(result.error);
      void client.invalidateQueries({ queryKey: key });
    });
  };

  return (
    // Not modal, so the rest of the shell is never aria-hidden with focusable content (axe).
    <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
      {variant === 'rail' ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger
              ref={landmark.ref}
              aria-label={NOTIFICATION_COPY.label(unread)}
              data-notifications-bell
              className={railButtonClass}
            >
              <Bell aria-hidden="true" className="size-[18px]" />
              {unread > 0 && (
                <span
                  aria-hidden="true"
                  data-unread-dot
                  className="absolute top-2 right-2 size-2.5 rounded-full border-2 border-rail bg-rail-current-icon"
                />
              )}
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="right" container={landmark.container}>
            {NOTIFICATION_COPY.heading}
          </TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="relative pointer-coarse:size-11"
            ref={landmark.ref}
            aria-label={NOTIFICATION_COPY.label(unread)}
            data-notifications-bell
          >
            <Bell aria-hidden="true" />
            {unread > 0 && (
              <span
                aria-hidden="true"
                data-unread-dot
                className="absolute top-1.5 right-1.5 size-2 rounded-full bg-primary ring-2 ring-background"
              />
            )}
          </Button>
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        container={landmark.container}
        align="end"
        side={variant === 'rail' ? 'right' : 'bottom'}
        className="w-[min(380px,calc(100vw-32px))] p-1"
        aria-label={NOTIFICATION_COPY.heading}
      >
        <div className="flex items-center gap-2">
          <DropdownMenuLabel className="flex-1 px-2 py-1.5 font-semibold text-[13.5px]">
            {NOTIFICATION_COPY.heading}
          </DropdownMenuLabel>
          {unread > 0 && (
            <DropdownMenuItem
              onSelect={markAll}
              className="h-auto flex-none px-2 py-1 font-medium text-primary text-xs underline-offset-4 hover:underline focus:underline"
            >
              {NOTIFICATION_COPY.markAllRead}
            </DropdownMenuItem>
          )}
        </div>
        <DropdownMenuSeparator />
        {data.items.length === 0 ? (
          <p className="px-2 py-3 text-center text-[13.5px] text-muted-foreground">
            {menu.isError
              ? NOTIFICATION_COPY.loadFailed
              : menu.isPending
                ? 'Loading…'
                : NOTIFICATION_COPY.empty}
          </p>
        ) : (
          <div className="max-h-[min(480px,70vh)] overflow-y-auto">
            {data.items.map((item) => {
              const { icon: Icon, tone } = KIND_ICON[item.kind];
              const isUnread = item.readAt === null;
              return (
                <DropdownMenuItem
                  key={item.id}
                  onSelect={() => openItem(item)}
                  data-notification={item.id}
                  data-unread={isUnread ? 'true' : undefined}
                  className="items-start gap-2.5 py-2"
                >
                  <Icon aria-hidden="true" className={cn('mt-0.5 size-4 flex-none', tone)} />
                  <span
                    className={cn(
                      'line-clamp-2 min-w-0 flex-1 text-[13px] leading-snug',
                      isUnread ? 'font-medium' : 'text-muted-foreground',
                    )}
                  >
                    {isUnread && (
                      <>
                        <span aria-hidden="true">● </span>
                        <span className="sr-only">Unread: </span>
                      </>
                    )}
                    {item.title}: {item.body}
                  </span>
                  <span className="sr-only">, </span>
                  <time
                    dateTime={item.createdAt}
                    className="mt-0.5 flex-none text-muted-foreground text-xs tabular-nums"
                  >
                    {notificationAge(item.createdAt, new Date(now))}
                  </time>
                </DropdownMenuItem>
              );
            })}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
