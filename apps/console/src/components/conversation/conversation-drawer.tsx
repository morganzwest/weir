'use client';

// The conversation drawer (D-317): any agent conversation, on any channel, shown over the page
// the way the Playground shows it. "Chat and reasoning" is the live log with what each reply read
// (open by default), its model, version, usage and cost; "Behind the scenes" is the causation
// trace. Opened by `?conversation=<id>` on any workspace page, so it can be linked and shared;
// closing it removes the parameter. Needs `events:read` and `runs:read`, as the Playground.

import { formatMicroPence, hubspotThreadOf } from '@weir/schemas';
import {
  Badge,
  Button,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@weir/ui';
import { ArrowUpRight, Bot } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useRef } from 'react';
import {
  CONVERSATION_COPY,
  CONVERSATION_PARAM,
  conversationHref,
  conversationSummary,
} from '../../lib/conversation/drawer';
import { formatDateTime } from '../../lib/events/format';
import type { TenantParams } from '../../server/tenant-context';
import { ShadowConversationButton } from '../shadow/start-shadow';
import { CausationTracePanel } from '../trace/causation-trace-panel';
import { LogItem, Typing, WritingBubble } from './conversation-log';
import { useConversationLog } from './use-conversation-log';

export interface ConversationDrawerProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  /** D-320: may start a shadow run (`agents:write`). */
  canShadow?: boolean;
}

/** Reads `?conversation=` and shows the drawer for it. Mounted once per workspace layout. */
export function ConversationDrawerHost(props: ConversationDrawerProps) {
  const search = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const conversationId = search.get(CONVERSATION_PARAM);
  const onClose = useCallback(() => {
    router.replace(conversationHref(pathname, search.toString(), null), { scroll: false });
  }, [router, pathname, search]);
  return <ConversationDrawer {...props} conversationId={conversationId} onClose={onClose} />;
}

function ConversationDrawer({
  params,
  base,
  workspaceId,
  timeZone,
  conversationId,
  onClose,
  canShadow = false,
}: ConversationDrawerProps & { conversationId: string | null; onClose: () => void }) {
  const { log, data, correlationId, items, writing, details } = useConversationLog(
    params,
    workspaceId,
    conversationId,
  );
  // Keeps the last conversation on screen while the drawer animates closed.
  const shownId = useRef<string | null>(null);
  if (conversationId) shownId.current = conversationId;
  const summary = data ? conversationSummary(data) : null;
  const firstEventId = items.find((i) => i.kind === 'user')?.id ?? null;
  // D-320: a HubSpot conversation can be replayed against the agent that answered it.
  const shadowAgentId =
    canShadow && conversationId && hubspotThreadOf(conversationId)
      ? (data?.turns.at(-1)?.agentId ?? null)
      : null;

  return (
    <Sheet open={conversationId !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        data-testid="conversation-drawer"
        confirmDiscard={false}
        className="sm:max-w-[760px]"
      >
        <SheetHeader className="gap-2">
          <SheetTitle className="font-heading text-[20px]">
            {data ? CONVERSATION_COPY.title(summary?.guestName ?? null) : CONVERSATION_COPY.loading}
          </SheetTitle>
          <SheetDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {summary?.startedAt ? (
              <span>Started {formatDateTime(summary.startedAt, timeZone)}</span>
            ) : null}
            {shownId.current ? (
              <code className="break-all font-mono text-[12px]">{shownId.current}</code>
            ) : null}
          </SheetDescription>
          {summary ? (
            <div className="flex flex-wrap gap-2">
              {summary.handedOff ? (
                <Badge variant="approval" className="gap-1">
                  <ArrowUpRight aria-hidden="true" className="size-3" />
                  {CONVERSATION_COPY.handedOff}
                </Badge>
              ) : null}
              <Badge variant="agent" className="gap-1">
                <Bot aria-hidden="true" className="size-3" />
                {CONVERSATION_COPY.replies(summary.replies)}
              </Badge>
              {summary.costMicroPence > 0 ? (
                <Badge variant="secondary">
                  {CONVERSATION_COPY.total(formatMicroPence(summary.costMicroPence))}
                </Badge>
              ) : null}
            </div>
          ) : null}
        </SheetHeader>
        <SheetBody className="px-0 py-0">
          {log.isError ? (
            <div className="flex flex-col items-start gap-3 px-6 py-5">
              <p className="font-medium">{CONVERSATION_COPY.failed}</p>
              <p className="text-muted-foreground">{CONVERSATION_COPY.failedHint}</p>
              <Button variant="outline" size="sm" onClick={() => void log.refetch()}>
                Try again
              </Button>
            </div>
          ) : !data ? (
            <div className="flex flex-col gap-3 px-6 py-5" aria-hidden="true">
              <Skeleton className="ml-auto h-10 w-2/3" />
              <Skeleton className="h-24 w-full" />
              <Skeleton className="h-10 w-2/3" />
            </div>
          ) : (
            <Tabs defaultValue="chat" className="gap-0">
              <div className="sticky top-0 z-10 bg-background px-6 pt-3">
                <TabsList variant="underline">
                  <TabsTrigger value="chat">{CONVERSATION_COPY.tabs.chat}</TabsTrigger>
                  <TabsTrigger value="trace">{CONVERSATION_COPY.tabs.trace}</TabsTrigger>
                </TabsList>
              </div>
              <TabsContent value="chat" className="px-6 py-5">
                <div
                  role="log"
                  aria-live="polite"
                  aria-label="Conversation"
                  data-testid="conversation-log"
                  className="flex flex-col gap-3"
                >
                  {items.length === 0 ? (
                    <p className="text-muted-foreground">{CONVERSATION_COPY.empty}</p>
                  ) : null}
                  {items.map((item) => (
                    <LogItem
                      key={item.id}
                      item={item}
                      base={base}
                      timeZone={timeZone}
                      defaultOpen
                      detail={
                        item.kind === 'user' || !item.turnId ? undefined : details.get(item.turnId)
                      }
                    />
                  ))}
                  {writing.map((d) => (
                    <WritingBubble key={`${d.turnId}:reply`} text={d.text} />
                  ))}
                  {data.typing && writing.length === 0 ? <Typing /> : null}
                </div>
                <p className="mt-4 text-[12px] text-muted-foreground">
                  {CONVERSATION_COPY.liveHint}
                </p>
              </TabsContent>
              <TabsContent value="trace" className="px-6 py-5">
                {correlationId && firstEventId ? (
                  <CausationTracePanel
                    params={params}
                    workspaceId={workspaceId}
                    base={base}
                    correlationId={correlationId}
                    timeZone={timeZone}
                    highlightId={firstEventId}
                  />
                ) : (
                  <p className="text-muted-foreground">{CONVERSATION_COPY.empty}</p>
                )}
              </TabsContent>
            </Tabs>
          )}
        </SheetBody>
        {summary?.handedOff || (shadowAgentId && conversationId) ? (
          <div className="flex flex-wrap gap-2 border-t px-6 py-3">
            {summary?.handedOff ? (
              <Button asChild variant="outline" size="sm">
                <Link href={`${base}/handoffs`}>{CONVERSATION_COPY.openHandoffs}</Link>
              </Button>
            ) : null}
            {shadowAgentId && conversationId ? (
              <ShadowConversationButton
                params={params}
                agentId={shadowAgentId}
                conversationId={conversationId}
              />
            ) : null}
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
