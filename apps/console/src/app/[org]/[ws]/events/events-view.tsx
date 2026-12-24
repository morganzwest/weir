'use client';

// The Events page (T1.8, SPEC FR-20, FR-25, FR-26, prototype main-pages.md §2 and §4, D-07, D-08,
// D-91, D-93): header with Pause stream and Send event, toolbar with search, source, event name,
// status tabs with counts and Clear filters, the paused banner, the live table with Load more, and
// the event sheet. Filters and the open event live in the URL so a view can be shared.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { EventCounts, EventListItem, EventPage, SentEvent } from '@weir/core';
import {
  EVENT_SHEET_PARAM,
  EVENT_SOURCE_GROUPS,
  type EventCursor,
  type EventListFilters,
  type EventSourceGroup,
  type EventStatusFilter,
  eventFiltersToSearchParams,
  hasActiveFilters,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  cn,
  EmptyState,
  Input,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SourceLabel,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsCount,
  TabsList,
  TabsTrigger,
  toast,
} from '@weir/ui';
import { Bot, Loader2, Pause, Play, Search, Send, X, Zap } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type EventsActionResult,
  eventCountsAction,
  eventNamesAction,
  eventPauseCutoffAction,
  eventsSinceAction,
} from '../../../../actions/events';
import { liveQueryKey } from '../../../../components/live/live-provider';
import {
  formatCount,
  formatDateTime,
  formatTime,
  loadMoreLabel,
  plural,
  runsTriggered,
} from '../../../../lib/events/format';
import type { ShownRow } from '../../../../lib/events/live-list';
import { formatRecentTime } from '../../../../lib/events/recent-time';
import { PALETTE_INTENTS } from '../../../../lib/palette';
import { useNow } from '../../../../lib/runs/use-now';
import { usePaletteIntent } from '../../../../lib/use-palette-intent';
import type { TenantParams } from '../../../../server/tenant-context';
import { EventSheet, type SheetTab } from './event-sheet';
import { SendEventDialog } from './send-event-dialog';
import { useEventsList } from './use-events-list';
import { useReturnFocus } from './use-return-focus';

const ALL_NAMES = '__all__';
const SEARCH_DEBOUNCE_MS = 300;
const STATUS_TABS: readonly { value: EventStatusFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'accepted', label: 'Accepted' },
  { value: 'blocked', label: 'Blocked' },
];

function unwrap<T>(result: EventsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export interface EventsViewProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  canSend: boolean;
  initialFilters: EventListFilters;
  initialPage: EventPage;
  initialCounts: EventCounts;
  initialNames: string[];
  initialEventId: string | null;
  initialSendOpen: boolean;
}

export function EventsView(props: EventsViewProps) {
  const { params, base, workspaceId, timeZone, canSend } = props;
  const queryClient = useQueryClient();
  const [filters, setFilters] = useState(props.initialFilters);
  const [search, setSearch] = useState(props.initialFilters.q);
  /**
   * The paused view: `at` is when the person paused (their clock, shown in the banner only);
   * `cut` is where the server cut the view (D-96), null until it answers.
   */
  const [pause, setPause] = useState<{ at: string; cut: EventCursor | null } | null>(null);
  const paused = pause !== null;
  const cut = pause?.cut ?? null;
  const [sheetId, setSheetId] = useState(props.initialEventId);
  const [sheetTab, setSheetTab] = useState<SheetTab>('overview');
  const [sendOpen, setSendOpen] = useState(canSend && props.initialSendOpen);
  // The command palette (T6.5) opens Send event or an event while this page is already showing.
  usePaletteIntent(PALETTE_INTENTS.send, () => {
    if (canSend) setSendOpen(true);
  });
  const urlEventId = useSearchParams().get(EVENT_SHEET_PARAM);
  useEffect(() => {
    if (urlEventId && urlEventId.length <= 100) setSheetId(urlEventId);
  }, [urlEventId]);

  const list = useEventsList({
    params,
    filters,
    paused,
    until: cut,
    initialPage: props.initialPage,
  });

  // While pausing, the counts keep their last value until the cut-off is known.
  const countsAt = paused ? (cut ?? 'pausing') : null;
  const counts = useQuery({
    queryKey: liveQueryKey(workspaceId, 'events', 'counts', countsAt),
    queryFn: async () => unwrap(await eventCountsAction(params, { until: cut })),
    initialData: paused ? undefined : props.initialCounts,
    enabled: !paused || cut !== null,
    placeholderData: (previous) => previous,
  });
  const names = useQuery({
    queryKey: liveQueryKey(workspaceId, 'events', 'names'),
    queryFn: async () => unwrap(await eventNamesAction(params)),
    initialData: props.initialNames,
  });
  const since = useQuery({
    queryKey: liveQueryKey(workspaceId, 'events', 'since', cut),
    queryFn: async () => unwrap(await eventsSinceAction(params, cut)),
    enabled: cut !== null,
    placeholderData: 0,
  });

  // Counts move whenever something arrived; a live message may have been missed (a reset or a
  // reconnect), so a change in the counts also looks for newer rows.
  const countsUpdatedAt = counts.dataUpdatedAt;
  const { fetchNewer } = list;
  const firstCounts = useRef(countsUpdatedAt);
  useEffect(() => {
    if (countsUpdatedAt === firstCounts.current) return;
    firstCounts.current = countsUpdatedAt;
    if (!paused) void fetchNewer();
  }, [countsUpdatedAt, paused, fetchNewer]);

  // Mirror filters and the open event in the URL without a navigation (shareable views).
  useEffect(() => {
    const query = eventFiltersToSearchParams(filters);
    if (sheetId) query.set(EVENT_SHEET_PARAM, sheetId);
    const next = `${window.location.pathname}${query.size > 0 ? `?${query}` : ''}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [filters, sheetId]);

  // Search: debounced into the filters.
  useEffect(() => {
    const q = search.trim();
    if (q === filters.q) return;
    const timer = window.setTimeout(
      () => setFilters((current) => ({ ...current, q })),
      SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [search, filters.q]);

  const updateFilters = (patch: Partial<EventListFilters>) =>
    setFilters((current) => ({ ...current, ...patch }));

  const clearFilters = () => {
    setSearch('');
    setFilters({ q: '', source: 'all', name: null, status: 'all' });
  };

  // `fetchNewer` reads the pause state from a ref updated on render, so it runs after the render.
  const resumeRequested = useRef(false);
  /** Bumped by every pause and resume so a late cut-off for an earlier pause is dropped. */
  const pauseRequest = useRef(0);
  const togglePause = () => {
    const mine = ++pauseRequest.current;
    if (pause === null) {
      // Freeze now; the server names the cut-off (its newest stored event, D-96), never this
      // browser's clock, which may be ahead of or behind the servers'.
      list.release();
      setPause({ at: new Date().toISOString(), cut: null });
      void eventPauseCutoffAction(params).then((result) => {
        if (mine !== pauseRequest.current) return;
        if (result.ok) {
          setPause((current) => current && { ...current, cut: result.value });
        } else {
          toast.error('Could not pause the stream', { description: result.error });
          resumeRequested.current = true;
          setPause(null);
        }
      });
    } else {
      // Catch up from the newest row shown once the pause is lifted; new rows flash as they arrive.
      resumeRequested.current = true;
      setPause(null);
    }
  };

  useEffect(() => {
    if (!paused && resumeRequested.current) {
      resumeRequested.current = false;
      void fetchNewer({ reveal: true });
    }
  }, [paused, fetchNewer]);

  const openEvent = useCallback((id: string) => setSheetId(id), []);
  const closeSheet = useCallback(() => setSheetId(null), []);
  const restoreFocus = useReturnFocus(sheetId !== null);

  const afterSend = (sent: SentEvent, kind: 'send' | 'replay') => {
    void queryClient.invalidateQueries({ queryKey: liveQueryKey(workspaceId, 'events') });
    void fetchNewer({ reveal: true });
    const open = {
      label: kind === 'send' ? 'View' : 'Open',
      onClick: () => openEvent(sent.event.id),
    };
    if (sent.accepted) {
      toast.success(kind === 'send' ? 'Event accepted' : 'Replayed', {
        description: runsTriggered(sent.event.id, sent.runCount),
        action: open,
        duration: 7000,
      });
    } else {
      toast.error(kind === 'send' ? 'Gateway blocked the event' : 'Replay blocked', {
        description: sent.event.reason ?? undefined,
        action: { ...open, label: kind === 'send' ? 'Details' : 'Open' },
        duration: 7000,
      });
    }
  };

  const total = counts.data ?? props.initialCounts;
  const active = hasActiveFilters(filters);
  const rows = list.state.rows;
  const newSincePause = since.data ?? 0;

  return (
    <>
      <PageHeader
        title="Events"
        description="Everything that reaches the bus, after the gateway’s schema, permission, hop and idempotency checks. Select an event for its payload, checks and full causation chain."
        actions={
          <>
            <Button variant="outline" aria-pressed={paused} onClick={togglePause}>
              {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
              {paused ? 'Resume stream' : 'Pause stream'}
            </Button>
            {canSend ? (
              <Button onClick={() => setSendOpen(true)}>
                <Send aria-hidden="true" />
                Send event
              </Button>
            ) : null}
          </>
        }
      />
      <Tabs
        value={filters.status}
        onValueChange={(value) => updateFilters({ status: value as EventStatusFilter })}
        className="gap-0"
      >
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] max-w-[340px] flex-1">
            <Search
              aria-hidden="true"
              className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground"
            />
            <Input
              type="search"
              className="pl-9"
              placeholder="Search name, ID, correlation or payload"
              aria-label="Search events"
              value={search}
              maxLength={200}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Select
            value={filters.source}
            onValueChange={(value) => updateFilters({ source: value as EventSourceGroup })}
          >
            <SelectTrigger aria-label="Source" className="w-auto">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(EVENT_SOURCE_GROUPS).map(([value, group]) => (
                <SelectItem key={value} value={value}>
                  {group.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select
            value={filters.name ?? ALL_NAMES}
            onValueChange={(value) => updateFilters({ name: value === ALL_NAMES ? null : value })}
          >
            <SelectTrigger aria-label="Event name" className="w-auto max-w-[260px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_NAMES}>All event names</SelectItem>
              {filters.name && !names.data.includes(filters.name) ? (
                <SelectItem value={filters.name}>{filters.name}</SelectItem>
              ) : null}
              {names.data.map((name) => (
                <SelectItem key={name} value={name}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <TabsList aria-label="Status">
            {STATUS_TABS.map((tab) => (
              <TabsTrigger key={tab.value} value={tab.value}>
                {tab.label}
                <TabsCount>{formatCount(total[tab.value])}</TabsCount>
              </TabsTrigger>
            ))}
          </TabsList>
          {active ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              <X aria-hidden="true" />
              Clear filters
            </Button>
          ) : null}
        </div>

        {pause !== null ? (
          <Alert
            variant="info"
            className="mb-4 flex flex-wrap items-center gap-3"
            role="status"
            // Busy until the server has named the cut-off (D-96).
            aria-busy={cut === null || undefined}
          >
            <Pause aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <AlertTitle>Stream paused at {formatTime(pause.at, timeZone)}</AlertTitle>
              <AlertDescription>
                {plural(newSincePause, 'new event')} arrived since. Events are still processed; only
                this view is frozen.
              </AlertDescription>
            </div>
            <Button variant="outline" size="sm" onClick={togglePause}>
              Show {formatCount(newSincePause)}
            </Button>
          </Alert>
        ) : null}

        <TabsContent value={filters.status}>
          <EventsList
            rows={rows}
            remaining={list.state.remaining}
            hasMore={list.state.nextCursor !== null}
            loadingMore={list.loadingMore}
            reloading={list.reloading}
            failed={list.failed}
            filtersActive={active}
            canSend={canSend}
            timeZone={timeZone}
            selectedId={sheetId}
            onOpen={openEvent}
            onLoadMore={() => void list.loadMore()}
            onRetry={() => void list.reload()}
            onClear={clearFilters}
            onSend={() => setSendOpen(true)}
            onReading={list.setReading}
            tableRef={list.tableRef}
          />
        </TabsContent>
      </Tabs>

      <EventSheet
        params={params}
        workspaceId={workspaceId}
        base={base}
        eventId={sheetId}
        timeZone={timeZone}
        canReplay={canSend}
        tab={sheetTab}
        onTabChange={setSheetTab}
        onClose={closeSheet}
        onCloseAutoFocus={restoreFocus}
        onOpenEvent={openEvent}
        onReplayed={(sent) => {
          closeSheet();
          afterSend(sent, 'replay');
        }}
      />
      {canSend ? (
        <SendEventDialog
          open={sendOpen}
          onOpenChange={setSendOpen}
          params={params}
          knownNames={names.data}
          onSent={(sent) => afterSend(sent, 'send')}
        />
      ) : null}
    </>
  );
}

/** `HH:mm:ss` today, `Yesterday, HH:mm`, then `d MMM, HH:mm`; the full timestamp as the title. */
function EventTime({
  ts,
  timeZone,
  now,
  className,
}: {
  ts: string;
  timeZone: string;
  now: number;
  className?: string;
}) {
  return (
    <time dateTime={ts} title={formatDateTime(ts, timeZone)} className={className}>
      {formatRecentTime(ts, timeZone, new Date(now))}
    </time>
  );
}

function EventsList({
  rows,
  remaining,
  hasMore,
  loadingMore,
  reloading,
  failed,
  filtersActive,
  canSend,
  timeZone,
  selectedId,
  onOpen,
  onLoadMore,
  onRetry,
  onClear,
  onSend,
  onReading,
  tableRef,
}: {
  rows: ShownRow<EventListItem>[];
  remaining: number;
  hasMore: boolean;
  loadingMore: boolean;
  reloading: boolean;
  failed: boolean;
  filtersActive: boolean;
  canSend: boolean;
  timeZone: string;
  selectedId: string | null;
  onOpen: (id: string) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onClear: () => void;
  onSend: () => void;
  onReading: (part: 'pointer' | 'focus', value: boolean) => void;
  /** Clears the reading flags when the table unmounts (no leave or blur event comes then). */
  tableRef: (element: HTMLTableElement | null) => void;
}) {
  // Rows from earlier days carry their date (D-190): the clock decides which day is today.
  const now = useNow(true, 60_000);
  if (failed && rows.length === 0) {
    return (
      <EmptyState
        icon={Zap}
        headingLevel={2}
        title="Events could not be loaded"
        description="Check your connection and try again."
        action={
          <Button variant="outline" onClick={onRetry}>
            Try again
          </Button>
        }
      />
    );
  }
  if (rows.length === 0) {
    if (reloading) {
      return (
        <p
          className="flex items-center justify-center gap-2 py-12 text-muted-foreground"
          role="status"
        >
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Loading events
        </p>
      );
    }
    return filtersActive ? (
      <EmptyState
        icon={Search}
        headingLevel={2}
        title="No matching events"
        description="Try a different search or clear the filters."
        action={
          <Button variant="outline" onClick={onClear}>
            Clear filters
          </Button>
        }
      />
    ) : (
      <EmptyState
        icon={Zap}
        headingLevel={2}
        title="No events yet"
        description="Events arrive from agents, webhooks, schedules and the API. Send one to see the gateway at work."
        action={
          canSend ? (
            <Button onClick={onSend}>
              <Send aria-hidden="true" />
              Send event
            </Button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div aria-busy={reloading || undefined}>
      <Table
        ref={tableRef}
        aria-label="Events"
        className={cn(reloading && 'opacity-60')}
        // Hold live rows while the table is being read (pointer or keyboard focus inside).
        onPointerEnter={() => onReading('pointer', true)}
        onPointerLeave={() => onReading('pointer', false)}
        onFocus={() => onReading('focus', true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onReading('focus', false);
        }}
      >
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="hidden sm:table-cell">Time</TableHead>
            <TableHead>Event</TableHead>
            <TableHead className="hidden sm:table-cell">Source</TableHead>
            <TableHead className="hidden sm:table-cell">Correlation</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Hop</TableHead>
            <TableHead className="hidden sm:table-cell">Triggered</TableHead>
            <TableHead>Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ item, fresh }) => (
            <TableRow
              key={item.id}
              data-event-id={item.id}
              data-state={item.id === selectedId ? 'selected' : undefined}
              data-fresh={fresh || undefined}
              className={cn('cursor-pointer', fresh && 'animate-flash motion-reduce:animate-none')}
              onClick={() => onOpen(item.id)}
            >
              <TableCell className="hidden whitespace-nowrap font-mono text-xs sm:table-cell">
                <EventTime ts={item.ts} timeZone={timeZone} now={now} />
              </TableCell>
              <TableCell>
                <span className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    className="cursor-pointer rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(item.id);
                    }}
                  >
                    <code className="break-all font-mono text-[12.5px] sm:whitespace-nowrap sm:break-normal">
                      {item.name}
                    </code>
                  </button>
                  {item.test ? <Badge variant="outline">test</Badge> : null}
                  {item.replayOf ? <Badge variant="outline">replay</Badge> : null}
                </span>
                {/* Narrow screens: time and source go under the name so Status stays in view. */}
                <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs sm:hidden">
                  <EventTime
                    ts={item.ts}
                    timeZone={timeZone}
                    now={now}
                    className="font-mono text-muted-foreground"
                  />
                  <SourceLabel kind={item.source.kind} label={item.source.label} />
                </span>
              </TableCell>
              <TableCell className="hidden sm:table-cell">
                <SourceLabel kind={item.source.kind} label={item.source.label} />
              </TableCell>
              <TableCell className="hidden font-mono text-muted-foreground text-xs sm:table-cell">
                {item.correlationId}
              </TableCell>
              <TableCell className="hidden text-right tabular-nums sm:table-cell">
                {item.hop}
              </TableCell>
              <TableCell className="hidden text-[13px] sm:table-cell">
                {item.runCount > 0 ? (
                  plural(item.runCount, 'run')
                ) : item.agentTurn ? (
                  <Badge variant="agent">
                    <Bot aria-hidden="true" />
                    agent
                  </Badge>
                ) : (
                  <span className="text-muted-foreground">–</span>
                )}
              </TableCell>
              <TableCell>
                <StatusBadge status={item.status} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {hasMore ? (
        <div className="mt-4 flex justify-center">
          <Button
            variant="outline"
            onClick={onLoadMore}
            disabled={loadingMore}
            aria-disabled={loadingMore}
          >
            {loadingMore ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            {loadMoreLabel(remaining)}
          </Button>
        </div>
      ) : (
        <p className="mt-2 text-center text-muted-foreground text-xs">
          {plural(rows.length, 'event')}
        </p>
      )}
    </div>
  );
}
