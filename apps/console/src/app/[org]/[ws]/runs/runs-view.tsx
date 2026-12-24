'use client';

// The Runs page (T2.8, SPEC FR-74, prototype main-pages.md §5, Appendix A mon#8, D-105): status
// tabs with counts, the Flow filter, search and "Include test runs", the live table with "Load
// more". Filters live in the URL so a view can be shared. Every live `runs` message refetches the
// newest page and the counts; older pages load by cursor and refresh only when a message names one
// of their runs (D-196). New rows flash once and are held back while the table is being read.

import { useQuery } from '@tanstack/react-query';
import type { RunCounts, RunFlowOption, RunListItem, RunPage } from '@weir/core';
import {
  hasActiveRunFilters,
  isActiveRunStatus,
  RUN_COUNT_CAP,
  RUN_PAGE_SIZE,
  RUN_STATUS_TABS,
  RUN_TAB_LABELS,
  type RunListFilters,
  type RunStatusTab,
  runFiltersToSearchParams,
  runVersionLabel,
} from '@weir/schemas';
import {
  Badge,
  Button,
  Checkbox,
  cn,
  EmptyState,
  Input,
  Label,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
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
} from '@weir/ui';
import { Loader2, Play, Search, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { loadRunsAction, type RunsActionResult, runCountsAction } from '../../../../actions/runs';
import {
  type LiveSignal,
  liveQueryKey,
  useLiveTopic,
} from '../../../../components/live/live-provider';
import { formatTime } from '../../../../lib/events/format';
import { formatCostCell, formatDuration, runDurationMs } from '../../../../lib/runs/format';
import { mergeRuns, type ShownRun } from '../../../../lib/runs/live-rows';
import {
  combineRunPages,
  headLeavesGap,
  type OlderPage,
  pagesShowing,
} from '../../../../lib/runs/run-pages';
import { useNow } from '../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../server/tenant-context';

const ALL_FLOWS = '__all__';
/** Stable empty list, so effects keyed on the older pages do not rerun every render. */
const NO_PAGES: OlderPage<RunListItem>[] = [];
const SEARCH_DEBOUNCE_MS = 300;
const numbers = new Intl.NumberFormat('en-GB');

const formatCount = (n: number) =>
  n > RUN_COUNT_CAP ? `${numbers.format(RUN_COUNT_CAP)}+` : numbers.format(n);

function unwrap<T>(result: RunsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export interface RunsViewProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  initialFilters: RunListFilters;
  initialPage: RunPage;
  initialCounts: RunCounts;
  flows: RunFlowOption[];
  initialHasRuns: boolean;
}

export function RunsView(props: RunsViewProps) {
  const { params, base, workspaceId, timeZone, flows } = props;
  const [filters, setFilters] = useState(props.initialFilters);
  const [search, setSearch] = useState(props.initialFilters.q);
  const initialKey = useRef(JSON.stringify(props.initialFilters));
  const filtersKey = JSON.stringify(filters);

  // The newest page is live: every `runs` message refetches it and the counts (D-196).
  const list = useQuery({
    queryKey: liveQueryKey(workspaceId, 'runs', 'list', filtersKey),
    queryFn: async () => unwrap(await loadRunsAction(params, { filters, limit: RUN_PAGE_SIZE })),
    initialData: filtersKey === initialKey.current ? props.initialPage : undefined,
    placeholderData: (previous) => previous,
  });

  // Older pages: loaded by cursor and kept as snapshots for the filters they were loaded for.
  const [older, setOlder] = useState<{ key: string; pages: OlderPage<RunListItem>[] }>({
    key: filtersKey,
    pages: [],
  });
  const olderPages = older.key === filtersKey ? older.pages : NO_PAGES;
  const olderRef = useRef(olderPages);
  olderRef.current = olderPages;
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);

  const refreshOlder = useCallback(
    async (indexes: number[]) => {
      const key = filtersKey;
      for (const index of indexes) {
        const page = olderRef.current[index];
        if (!page) continue;
        const result = await loadRunsAction(params, {
          filters,
          limit: RUN_PAGE_SIZE,
          cursor: page.cursor,
        });
        if (!result.ok) continue;
        setOlder((current) =>
          current.key !== key || !current.pages[index]
            ? current
            : {
                key,
                pages: current.pages.map((p, i) =>
                  i === index ? { cursor: p.cursor, ...result.value } : p,
                ),
              },
        );
      }
    },
    [filters, filtersKey, params],
  );
  const pendingOlder = useRef<{ indexes: Set<number>; timer: number | null }>({
    indexes: new Set(),
    timer: null,
  });
  const onSignal = useCallback(
    (signal: LiveSignal) => {
      const pages = olderRef.current;
      if (pages.length === 0) return;
      const hits =
        signal.kind === 'stale' || (signal.kind === 'touch' && signal.touch.subject === null)
          ? pages.map((_, index) => index)
          : pagesShowing(pages, {
              subjectId:
                signal.kind === 'message'
                  ? signal.message.subject.id
                  : (signal.touch.subject?.id ?? null),
              correlationId: signal.kind === 'message' ? signal.message.correlationId : null,
            });
      if (hits.length === 0) return;
      const pending = pendingOlder.current;
      for (const index of hits) pending.indexes.add(index);
      if (pending.timer !== null) return;
      // Batches a burst of messages (one run writes several entries) into one refresh per page.
      pending.timer = window.setTimeout(() => {
        const indexes = [...pending.indexes];
        pending.indexes.clear();
        pending.timer = null;
        void refreshOlder(indexes);
      }, 300);
    },
    [refreshOlder],
  );
  useEffect(
    () => () => {
      if (pendingOlder.current.timer !== null) window.clearTimeout(pendingOlder.current.timer);
    },
    [],
  );
  useLiveTopic('runs', undefined, { onSignal });
  const counts = useQuery({
    queryKey: liveQueryKey(workspaceId, 'runs', 'counts', filters.test),
    queryFn: async () => unwrap(await runCountsAction(params, { test: filters.test })),
    initialData: filters.test === props.initialFilters.test ? props.initialCounts : undefined,
    placeholderData: (previous) => previous,
  });

  // Rows on screen: merged from each fetch, held while the table is being read (D-105).
  const [shown, setShown] = useState<ShownRun<RunListItem>[]>(() =>
    props.initialPage.items.map((item) => ({ item, fresh: false })),
  );
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const reading = useRef({ pointer: false, focus: false });
  const [readingNow, setReadingNow] = useState(false);
  const shownFor = useRef(filtersKey);
  const data = list.data;
  const dataIsCurrent = !list.isPlaceholderData;

  // More runs arrived between two ticks than the newest page holds: the older pages no longer
  // join up with it, so they are dropped (the person loads them again).
  const gap =
    data && dataIsCurrent ? headLeavesGap(data.items, RUN_PAGE_SIZE, olderPages[0]) : false;
  useEffect(() => {
    if (gap) setOlder({ key: filtersKey, pages: [] });
  }, [gap, filtersKey]);

  useEffect(() => {
    if (!data || !dataIsCurrent || gap) return;
    // New filters: replace the rows without flashing.
    const current = shownFor.current === filtersKey ? shownRef.current : [];
    shownFor.current = filtersKey;
    setShown(mergeRuns(current, combineRunPages(data.items, olderPages), readingNow).rows);
  }, [data, dataIsCurrent, filtersKey, readingNow, olderPages, gap]);

  const lastPage = olderPages.at(-1);
  const nextCursor = lastPage ? lastPage.nextCursor : (data?.nextCursor ?? null);
  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const key = filtersKey;
    setLoadingMore(true);
    setMoreFailed(false);
    const result = await loadRunsAction(params, {
      filters,
      limit: RUN_PAGE_SIZE,
      cursor: nextCursor,
    });
    setLoadingMore(false);
    if (!result.ok) {
      setMoreFailed(true);
      return;
    }
    setOlder((current) => ({
      key,
      pages: [
        ...(current.key === key ? current.pages : []),
        { cursor: nextCursor, ...result.value },
      ],
    }));
  };

  const setReading = useCallback((part: 'pointer' | 'focus', value: boolean) => {
    reading.current[part] = value;
    setReadingNow(reading.current.pointer || reading.current.focus);
  }, []);

  // Mirror the filters in the URL without a navigation (shareable views).
  useEffect(() => {
    const query = runFiltersToSearchParams(filters);
    const next = `${window.location.pathname}${query.size > 0 ? `?${query}` : ''}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [filters]);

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

  const updateFilters = (patch: Partial<RunListFilters>) => {
    setMoreFailed(false);
    setFilters((current) => ({ ...current, ...patch }));
  };
  const clearFilters = () => {
    setSearch('');
    updateFilters({ q: '', status: 'all', flowId: null });
  };

  const total = counts.data ?? props.initialCounts;
  const remaining = lastPage ? lastPage.remaining : (data?.remaining ?? 0);
  const hasRuns = props.initialHasRuns || total.all > 0 || shown.length > 0;
  const testId = useId();
  const loadingFirst = list.isFetching && list.isPlaceholderData && shownFor.current !== filtersKey;

  return (
    <>
      <PageHeader
        title="Runs"
        description="Durable executions. Each step is checkpointed, so a run survives restarts, waits for people or events, and resumes from where it stopped."
      />
      <Tabs
        value={filters.status}
        onValueChange={(value) => updateFilters({ status: value as RunStatusTab })}
        className="gap-0"
      >
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <TabsList aria-label="Status">
            {RUN_STATUS_TABS.map((tab) => (
              <TabsTrigger key={tab} value={tab}>
                {RUN_TAB_LABELS[tab]}
                <TabsCount>{formatCount(total[tab])}</TabsCount>
              </TabsTrigger>
            ))}
          </TabsList>
          <Select
            value={filters.flowId ?? ALL_FLOWS}
            onValueChange={(value) => updateFilters({ flowId: value === ALL_FLOWS ? null : value })}
          >
            <SelectTrigger aria-label="Flow" className="w-auto max-w-[260px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_FLOWS}>All flows</SelectItem>
              {filters.flowId && !flows.some((flow) => flow.id === filters.flowId) ? (
                <SelectItem value={filters.flowId}>Deleted flow</SelectItem>
              ) : null}
              {flows.map((flow) => (
                <SelectItem key={flow.id} value={flow.id}>
                  {flow.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="relative min-w-[200px] max-w-[300px] flex-1">
            <Search
              aria-hidden="true"
              className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground"
            />
            <Input
              type="search"
              className="pl-9"
              placeholder="Run ID, correlation or guest"
              aria-label="Search runs"
              value={search}
              maxLength={200}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="flex min-h-9 items-center gap-2">
            <Checkbox
              id={testId}
              checked={filters.test}
              onCheckedChange={(checked) => updateFilters({ test: checked === true })}
            />
            <Label htmlFor={testId} className="cursor-pointer font-normal text-[13px]">
              Include test runs
            </Label>
          </div>
          {hasActiveRunFilters(filters) ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              <X aria-hidden="true" />
              Clear filters
            </Button>
          ) : null}
        </div>

        <TabsContent value={filters.status}>
          <RunsTable
            rows={shown}
            base={base}
            timeZone={timeZone}
            remaining={nextCursor ? remaining : 0}
            loadingMore={loadingMore}
            moreFailed={moreFailed}
            loadingFirst={loadingFirst}
            failed={list.isError && shown.length === 0}
            hasRuns={hasRuns}
            onLoadMore={() => void loadMore()}
            onRetry={() => void list.refetch()}
            onClear={clearFilters}
            onReading={setReading}
          />
        </TabsContent>
      </Tabs>
    </>
  );
}

function RunsTable({
  rows,
  base,
  timeZone,
  remaining,
  loadingMore,
  moreFailed,
  loadingFirst,
  failed,
  hasRuns,
  onLoadMore,
  onRetry,
  onClear,
  onReading,
}: {
  rows: ShownRun<RunListItem>[];
  base: string;
  timeZone: string;
  remaining: number;
  loadingMore: boolean;
  /** The last "Load more" failed: the button offers to try again. */
  moreFailed: boolean;
  loadingFirst: boolean;
  failed: boolean;
  hasRuns: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
  onClear: () => void;
  onReading: (part: 'pointer' | 'focus', value: boolean) => void;
}) {
  const router = useRouter();
  const anyActive = rows.some((row) => isActiveRunStatus(row.item.status));
  const now = useNow(anyActive);

  // No leave or blur event comes when the table unmounts: clear the reading flags then.
  useEffect(
    () => () => {
      onReading('pointer', false);
      onReading('focus', false);
    },
    [onReading],
  );

  if (failed) {
    return (
      <EmptyState
        icon={Play}
        headingLevel={2}
        title="Runs could not be loaded"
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
    if (loadingFirst) {
      return (
        <p
          className="flex items-center justify-center gap-2 py-12 text-muted-foreground"
          role="status"
        >
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Loading runs
        </p>
      );
    }
    return hasRuns ? (
      <EmptyState
        icon={Play}
        headingLevel={2}
        title="No runs match"
        description="Change the filters to see more runs."
        action={
          <Button variant="outline" onClick={onClear}>
            Clear filters
          </Button>
        }
      />
    ) : (
      <EmptyState
        icon={Play}
        headingLevel={2}
        title="No runs yet"
        description="Publish a flow and send an event that triggers it."
      />
    );
  }

  return (
    <div aria-busy={loadingFirst || undefined}>
      <Table
        aria-label="Runs"
        className={cn(loadingFirst && 'opacity-60')}
        onPointerEnter={() => onReading('pointer', true)}
        onPointerLeave={() => onReading('pointer', false)}
        onFocus={() => onReading('focus', true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onReading('focus', false);
        }}
      >
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="hidden sm:table-cell">Run</TableHead>
            <TableHead>Flow</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="hidden sm:table-cell">Current or last step</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Duration</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Agent cost</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Started</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(({ item, fresh }) => {
            const href = `${base}/runs/${encodeURIComponent(item.id)}`;
            return (
              <TableRow
                key={item.id}
                data-run-id={item.id}
                data-fresh={fresh || undefined}
                className={cn(
                  'cursor-pointer',
                  fresh && 'animate-flash motion-reduce:animate-none',
                )}
                onClick={() => router.push(href)}
              >
                <TableCell className="hidden whitespace-nowrap sm:table-cell">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Link
                      href={href}
                      onClick={(e) => e.stopPropagation()}
                      className="rounded-sm font-mono text-xs outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                    >
                      {item.id}
                    </Link>
                    {item.test ? <Badge variant="outline">Test</Badge> : null}
                  </span>
                </TableCell>
                <TableCell>
                  {/* Narrow screens: the run ID is the link, so Flow and Status stay in view. */}
                  <Link
                    href={href}
                    onClick={(e) => e.stopPropagation()}
                    className="block max-w-[52vw] truncate rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring sm:hidden"
                  >
                    {item.flowName}
                  </Link>
                  <div className="hidden max-w-[240px] truncate font-medium sm:block">
                    {item.flowName}
                  </div>
                  <div className="max-w-[52vw] truncate text-muted-foreground text-xs sm:max-w-[240px]">
                    {runVersionLabel(item.flowVersion, item.draftRevision)} · {item.eventName}
                  </div>
                  <div className="flex max-w-[52vw] items-center gap-1.5 font-mono text-[11px] text-muted-foreground sm:hidden">
                    <span className="truncate">{item.id}</span>
                    {item.test ? <Badge variant="outline">Test</Badge> : null}
                  </div>
                </TableCell>
                <TableCell>
                  <StatusBadge status={item.status} />
                </TableCell>
                <TableCell className="hidden text-[13px] sm:table-cell">
                  {item.lastStep ?? <span className="text-muted-foreground">Starting</span>}{' '}
                  <span className="text-muted-foreground">({item.stepCount})</span>
                </TableCell>
                <TableCell className="hidden whitespace-nowrap text-right tabular-nums sm:table-cell">
                  {/* Ticks from the browser's clock, so the server's render differs by a moment. */}
                  <span suppressHydrationWarning>{formatDuration(runDurationMs(item, now))}</span>
                </TableCell>
                <TableCell className="hidden whitespace-nowrap text-right tabular-nums sm:table-cell">
                  {formatCostCell(item.costMicroPence)}
                </TableCell>
                <TableCell className="hidden whitespace-nowrap text-right text-muted-foreground tabular-nums sm:table-cell">
                  {item.startedAt ? (
                    <time dateTime={item.startedAt}>{formatTime(item.startedAt, timeZone)}</time>
                  ) : (
                    '–'
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {remaining > 0 ? (
        <div className="mt-4 flex flex-col items-center gap-2">
          {moreFailed ? (
            <p className="text-danger text-xs" role="status">
              Older runs could not be loaded. Try again.
            </p>
          ) : null}
          <Button
            variant="outline"
            onClick={onLoadMore}
            disabled={loadingMore}
            aria-disabled={loadingMore}
          >
            {loadingMore ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Load more ({formatCount(remaining)} remaining)
          </Button>
        </div>
      ) : null}
    </div>
  );
}
