'use client';

// Event sheet (T1.8, FR-25, FR-26, prototype main-pages.md §4.1 and §4.2, D-08, D-93): the event
// name, status, ID and time; Replay event, Copy ID and Ledger; Overview (blocked alert, key facts,
// the gateway checks as icon + word, what it triggered), Payload and Causation trace (T2.9, D-109)
// tabs. Events are immutable, so a loaded event is never refetched; the trace is live.

import { useQuery } from '@tanstack/react-query';
import type { EventDetail, EventTriggeredTurn, SentEvent } from '@weir/core';
import { conversationIdOf, type EventCheck, runVersionLabel } from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  CAUSATION_TREE_COPY,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  JsonView,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Skeleton,
  SourceLabel,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from '@weir/ui';
import {
  BookLock,
  Bot,
  CircleCheck,
  CircleX,
  Copy,
  CornerDownRight,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Workflow,
} from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { eventDetailAction, replayEventAction } from '../../../../actions/events';
import { useConversationLink } from '../../../../components/conversation/use-conversation-link';
import { CausationTracePanel } from '../../../../components/trace/causation-trace-panel';
import { CONVERSATION_COPY } from '../../../../lib/conversation/drawer';
import { copyText } from '../../../../lib/copy-text';
import { formatDateTime, formatNumber, payloadBytes } from '../../../../lib/events/format';
import type { TenantParams } from '../../../../server/tenant-context';
import { useReturnFocus } from './use-return-focus';

export type SheetTab = 'overview' | 'payload' | 'trace';

const NOT_FOUND = {
  title: 'Event not found',
  description: 'It may have been removed under the workspace’s retention policy.',
};

export function EventSheet({
  params,
  workspaceId,
  base,
  eventId,
  timeZone,
  canReplay,
  tab,
  onTabChange,
  onClose,
  onCloseAutoFocus,
  onOpenEvent,
  onReplayed,
}: {
  params: TenantParams;
  workspaceId: string;
  base: string;
  eventId: string | null;
  timeZone: string;
  canReplay: boolean;
  tab: SheetTab;
  onTabChange: (tab: SheetTab) => void;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  onOpenEvent: (id: string) => void;
  onReplayed: (sent: SentEvent) => void;
}) {
  const detail = useQuery({
    // Outside the live `events` key: a stored event never changes, so live updates skip it.
    queryKey: ['ws', workspaceId, 'event-detail', eventId],
    enabled: eventId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async (): Promise<EventDetail | null> => {
      const result = await eventDetailAction(params, eventId);
      if (result.ok) return result.value;
      if (result.code === 'not_found') return null;
      throw new Error(result.error);
    },
  });

  // Unknown or removed event: say so and close (prototype §4.1).
  const missing = eventId !== null && detail.isSuccess && detail.data === null;
  useEffect(() => {
    if (!missing) return;
    toast.error(NOT_FOUND.title, { description: NOT_FOUND.description });
    onClose();
  }, [missing, onClose]);

  // Keeps the last event on screen while the sheet animates closed.
  const shown = useRef<EventDetail | null>(null);
  if (detail.data) shown.current = detail.data;
  else if (eventId !== null) shown.current = null;
  const data = shown.current;
  return (
    <Sheet open={eventId !== null && !missing} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        data-testid="event-sheet"
        onCloseAutoFocus={onCloseAutoFocus}
        // The loading state has no description; the event view describes itself.
        {...(data ? {} : { 'aria-describedby': undefined })}
      >
        {data ? (
          <SheetView
            detail={data}
            base={base}
            params={params}
            workspaceId={workspaceId}
            timeZone={timeZone}
            canReplay={canReplay}
            tab={tab}
            onTabChange={onTabChange}
            onOpenEvent={onOpenEvent}
            onReplayed={onReplayed}
          />
        ) : (
          <SheetLoading failed={detail.isError} onRetry={() => void detail.refetch()} />
        )}
      </SheetContent>
    </Sheet>
  );
}

function SheetLoading({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  return (
    <>
      <SheetHeader>
        <SheetTitle>{failed ? 'Could not load this event' : 'Loading event'}</SheetTitle>
      </SheetHeader>
      <SheetBody>
        {failed ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-muted-foreground">Check your connection and try again.</p>
            <Button variant="outline" size="sm" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3" aria-hidden="true">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-32 w-full" />
          </div>
        )}
      </SheetBody>
    </>
  );
}

function SheetView({
  detail,
  base,
  params,
  workspaceId,
  timeZone,
  canReplay,
  tab,
  onTabChange,
  onOpenEvent,
  onReplayed,
}: {
  detail: EventDetail;
  base: string;
  params: TenantParams;
  workspaceId: string;
  timeZone: string;
  canReplay: boolean;
  tab: SheetTab;
  onTabChange: (tab: SheetTab) => void;
  onOpenEvent: (id: string) => void;
  onReplayed: (sent: SentEvent) => void;
}) {
  const { event } = detail;
  const [replayOpen, setReplayOpen] = useState(false);
  const ledgerHref = `${base}/ledger?${new URLSearchParams({ q: event.correlationId })}`;

  return (
    <>
      <SheetHeader className="gap-2">
        <SheetTitle>
          <code className="break-all font-mono text-base">{event.name}</code>
        </SheetTitle>
        <SheetDescription className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <StatusBadge status={event.status} />
          <span className="break-all font-mono text-foreground text-xs">{event.id}</span>
          {/* The separator stays with the date, so a wrap never leaves it dangling. */}
          <span className="whitespace-nowrap">
            <span aria-hidden="true">· </span>
            <time dateTime={event.ts}>{formatDateTime(event.ts, timeZone)}</time>
          </span>
        </SheetDescription>
        <div className="mt-1 flex flex-wrap gap-2">
          {canReplay ? (
            <Button variant="outline" size="sm" onClick={() => setReplayOpen(true)}>
              <RotateCcw aria-hidden="true" />
              Replay event
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void copyText(event.id, 'Event ID copied')}
          >
            <Copy aria-hidden="true" />
            Copy ID
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href={ledgerHref}>
              <BookLock aria-hidden="true" />
              Ledger
            </Link>
          </Button>
        </div>
      </SheetHeader>
      <SheetBody>
        <Tabs value={tab} onValueChange={(value) => onTabChange(value as SheetTab)}>
          <TabsList variant="underline" aria-label="Event details">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="payload">Payload</TabsTrigger>
            <TabsTrigger value="trace">Causation trace</TabsTrigger>
          </TabsList>
          <TabsContent value="overview" className="mt-1">
            <Overview detail={detail} base={base} onOpenEvent={onOpenEvent} />
          </TabsContent>
          <TabsContent value="payload" className="mt-1">
            <Payload data={event.data} />
          </TabsContent>
          <TabsContent value="trace" className="mt-1">
            <CausationTracePanel
              params={params}
              workspaceId={workspaceId}
              base={base}
              correlationId={event.correlationId}
              timeZone={timeZone}
              highlightId={event.id}
              onSelectEvent={onOpenEvent}
            />
          </TabsContent>
        </Tabs>
      </SheetBody>
      {canReplay ? (
        <ReplayDialog
          open={replayOpen}
          onOpenChange={setReplayOpen}
          params={params}
          eventId={event.id}
          onReplayed={onReplayed}
        />
      ) : null}
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </>
  );
}

const muted = (text: string) => <span className="text-muted-foreground">{text}</span>;

function Overview({
  detail,
  base,
  onOpenEvent,
}: {
  detail: EventDetail;
  base: string;
  onOpenEvent: (id: string) => void;
}) {
  const { event, cause, maxHops, triggered } = detail;
  return (
    <div className="flex flex-col gap-6">
      {event.status === 'blocked' ? (
        <Alert variant="danger">
          <ShieldAlert aria-hidden="true" />
          <AlertTitle>Blocked by the gateway</AlertTitle>
          <AlertDescription>{event.reason}</AlertDescription>
        </Alert>
      ) : null}
      <dl className="grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-4 gap-y-2.5 text-[13.5px]">
        <Fact label="Source">
          <SourceLabel kind={event.source.kind} label={event.source.label} />
        </Fact>
        <Fact label="Contract">
          {event.contractId ? (
            <Link
              href={`${base}/contracts/${encodeURIComponent(event.contractId)}`}
              className="break-all rounded-sm font-mono text-xs underline underline-offset-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {event.name} v{event.contractVersion ?? 1}
            </Link>
          ) : (
            muted('None')
          )}
        </Fact>
        <Fact label="Correlation">
          <button
            type="button"
            className="cursor-pointer break-all rounded-sm text-left font-mono text-xs underline decoration-dotted underline-offset-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => void copyText(event.correlationId, 'Correlation ID copied')}
          >
            {event.correlationId}
            <span className="sr-only"> (copy)</span>
          </button>
        </Fact>
        <Fact label="Caused by">
          {cause ? (
            <span className="flex flex-wrap items-center gap-x-2">
              <button
                type="button"
                className="cursor-pointer break-all rounded-sm text-left font-mono text-xs underline underline-offset-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onOpenEvent(cause.id)}
              >
                {cause.id}
              </button>
              <code className="font-mono text-xs">{cause.name}</code>
            </span>
          ) : event.causationId ? (
            <span className="break-all font-mono text-muted-foreground text-xs">
              {event.causationId}
            </span>
          ) : (
            muted('Origin of the chain')
          )}
        </Fact>
        <Fact label="Hop">
          {event.hop} of {maxHops}
        </Fact>
        <Fact label="Idempotency">
          {event.idempotencyKey ? (
            <span className="break-all font-mono text-xs">{event.idempotencyKey}</span>
          ) : (
            muted('None')
          )}
        </Fact>
      </dl>
      <section aria-labelledby="event-checks">
        <h3 id="event-checks" className="mb-2 font-semibold text-sm">
          Gateway checks
        </h3>
        <Checks checks={event.checks} />
      </section>
      <section aria-labelledby="event-triggered">
        <h3 id="event-triggered" className="mb-2 font-semibold text-sm">
          What it triggered
        </h3>
        {triggered.runs.length > 0 || triggered.turns.length > 0 || triggered.skips.length > 0 ? (
          <Triggered triggered={triggered} base={base} conversationId={conversationIdOf(event)} />
        ) : (
          <p className="text-[13px] text-muted-foreground">
            {event.status === 'blocked'
              ? 'Nothing: blocked events never reach flows or agents.'
              : triggered.agentPending
                ? 'An agent turn is being prepared…'
                : 'No published flow or agent listens to this event.'}
          </p>
        )}
      </section>
    </div>
  );
}

/** What an agent did with the event, worded as in the causation trace (prototype §4.1, D-123). */
function turnOutcome(turn: EventTriggeredTurn): ReactNode {
  const contract = turn.contractName ? (
    <code className="font-mono text-xs">{turn.contractName}</code>
  ) : null;
  switch (turn.outcome) {
    case 'called':
      return contract ? <>called {contract}</> : CAUSATION_TREE_COPY.turn.called;
    case 'blocked':
      return contract ? <>was blocked calling {contract}</> : 'was blocked by the gateway';
    default:
      return CAUSATION_TREE_COPY.turn[turn.outcome];
  }
}

/** Runs, agent turns and flows skipped as duplicates (prototype §4.1, D-103, D-105). */
function Triggered({
  triggered,
  base,
  conversationId,
}: {
  triggered: EventDetail['triggered'];
  base: string;
  /** D-317: the conversation the event belongs to; its turns open the conversation drawer. */
  conversationId: string | null;
}) {
  const conversationLink = useConversationLink();
  const runHref = (id: string) => `${base}/runs/${encodeURIComponent(id)}`;
  return (
    <ul className="flex flex-col divide-y rounded-[10px] border">
      {triggered.runs.map((run) => (
        <li key={run.id} data-run-id={run.id} className="flex items-center gap-3 px-3 py-2.5">
          <span
            aria-hidden="true"
            className="grid size-7 flex-none place-items-center rounded-full bg-muted text-muted-foreground"
          >
            <Workflow className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <Link
              href={runHref(run.id)}
              className="rounded-sm font-medium text-[13.5px] underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {run.flowName}
            </Link>
            <div className="truncate font-mono text-muted-foreground text-xs">
              {run.id} · {runVersionLabel(run.flowVersion, run.draftRevision)}
            </div>
          </div>
          <StatusBadge status={run.status} />
        </li>
      ))}
      {triggered.turns.map((turn) => (
        <li key={turn.id} data-turn-id={turn.id} className="flex items-start gap-3 px-3 py-2.5">
          <span
            aria-hidden="true"
            className="grid size-7 flex-none place-items-center rounded-full bg-agent-bg text-agent"
          >
            <Bot className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 text-[13.5px]">
            <div>
              <Link
                href={`${base}/agents/${encodeURIComponent(turn.agentId)}`}
                className="rounded-sm font-medium text-agent underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {turn.agentName}
              </Link>{' '}
              <span className="text-muted-foreground">{turnOutcome(turn)}</span>
            </div>
            {turn.reply ? (
              <q className="mt-0.5 block break-words text-muted-foreground text-xs">{turn.reply}</q>
            ) : null}
            {conversationId ? (
              <Link
                href={conversationLink(conversationId)}
                scroll={false}
                className="mt-1 inline-block rounded-sm font-medium text-agent text-xs underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {CONVERSATION_COPY.open}
              </Link>
            ) : null}
          </div>
        </li>
      ))}
      {triggered.skips.map((skip) => (
        <li
          key={`${skip.flowName}:${skip.duplicateOf}`}
          className="flex items-center gap-3 px-3 py-2.5"
        >
          <span
            aria-hidden="true"
            className="grid size-7 flex-none place-items-center rounded-full bg-muted text-muted-foreground"
          >
            <CornerDownRight className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="font-medium text-[13.5px]">{skip.flowName}</div>
            <div className="text-muted-foreground text-xs">
              Skipped: duplicate of{' '}
              <Link
                href={runHref(skip.duplicateOf)}
                className="rounded-sm font-mono underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              >
                {skip.duplicateOf}
              </Link>
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

const CHECK_RESULT = {
  pass: { icon: CircleCheck, word: 'Passed', className: 'text-success' },
  fail: { icon: CircleX, word: 'Failed', className: 'text-danger' },
  skip: { icon: CornerDownRight, word: 'Skipped', className: 'text-muted-foreground' },
} as const;

function Checks({ checks }: { checks: EventCheck[] }) {
  return (
    <div className="overflow-x-auto rounded-[10px] border">
      <table className="w-full border-collapse text-[13.5px]">
        <thead className="sr-only">
          <tr>
            <th scope="col">Result</th>
            <th scope="col">Check</th>
            <th scope="col" className="hidden sm:table-cell">
              Detail
            </th>
          </tr>
        </thead>
        <tbody>
          {checks.map((check) => {
            const result =
              check.ok === true
                ? CHECK_RESULT.pass
                : check.ok === false
                  ? CHECK_RESULT.fail
                  : CHECK_RESULT.skip;
            const Icon = result.icon;
            return (
              <tr key={check.k} data-check={check.k} className="border-b last:border-0">
                <td className="w-[92px] whitespace-nowrap px-3 py-2 align-top">
                  <span
                    className={`inline-flex items-center gap-1.5 font-medium text-xs ${result.className}`}
                  >
                    <Icon aria-hidden="true" className="size-4" />
                    {result.word}
                  </span>
                </td>
                <td className="px-1 py-2 align-top font-medium sm:w-[110px]">
                  {check.k}
                  {/* Narrow screens: the detail goes under the name instead of its own column. */}
                  <span className="block font-normal text-[13px] text-muted-foreground sm:hidden">
                    {check.d}
                  </span>
                </td>
                <td className="hidden px-3 py-2 align-top text-[13px] text-muted-foreground sm:table-cell">
                  {check.d}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Payload({ data }: { data: Record<string, unknown> }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] text-muted-foreground">
          {formatNumber(payloadBytes(data))} bytes
        </span>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => void copyText(JSON.stringify(data, null, 2), 'Payload copied')}
        >
          <Copy aria-hidden="true" />
          Copy
        </Button>
      </div>
      <JsonView value={data} label="Event payload" />
    </div>
  );
}

function ReplayDialog({
  open,
  onOpenChange,
  params,
  eventId,
  onReplayed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  eventId: string;
  onReplayed: (sent: SentEvent) => void;
}) {
  const [busy, setBusy] = useState(false);
  const restoreFocus = useReturnFocus(open);
  async function confirm() {
    setBusy(true);
    const result = await replayEventAction(params, eventId);
    setBusy(false);
    if (result.ok) {
      onOpenChange(false);
      onReplayed(result.value);
    } else {
      toast.error('Could not replay the event', { description: result.error });
    }
  }
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>Replay this event?</DialogTitle>
          <DialogDescription>
            A new event is sent with the same data and correlation. All checks run again except
            idempotency.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={busy}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="button" onClick={() => void confirm()} disabled={busy} aria-disabled={busy}>
            {busy ? (
              <Loader2 aria-hidden="true" className="animate-spin" />
            ) : (
              <RotateCcw aria-hidden="true" />
            )}
            Replay event
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
