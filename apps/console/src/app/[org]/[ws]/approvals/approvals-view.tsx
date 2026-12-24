'use client';

// The Approvals inbox (T4.2, SPEC FR-80..84, prototype main-pages.md §7, D-132, D-135): Pending
// and Decided tabs with counts, the list (pending oldest first, decided newest first), and the
// detail with the agent's recommendation, the context, what happens if approved or rejected and
// the decision. Every `approvals` message refetches the tab, the counts and the detail; new items
// flash once, nothing moves while the list is being read, and the detail is not replaced while
// focus is inside it, so a comment being typed survives. While the reader covers for an away
// member, a banner says so (D-280); delegated items carry a badge (D-279).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApprovalCounts, ApprovalCover, ApprovalDetail, ApprovalListItem } from '@weir/core';
import {
  APPROVAL_COPY,
  APPROVAL_COUNT_CAP,
  APPROVAL_SHEET_PARAM,
  APPROVAL_TAB_LABELS,
  APPROVAL_TABS,
  type ApprovalTab,
} from '@weir/schemas';
import {
  Badge,
  Button,
  cn,
  EmptyState,
  PageHeader,
  RiskBadge,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsCount,
  TabsList,
  TabsTrigger,
} from '@weir/ui';
import { CircleCheck, Inbox, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type ApprovalsActionResult,
  approvalCountsAction,
  approvalCoversAction,
  approvalDetailAction,
  loadApprovalsAction,
} from '../../../../actions/approvals';
import { liveQueryKey, useLiveTopic } from '../../../../components/live/live-provider';
import {
  decidedLine,
  type InboxRow,
  mergeInbox,
  nextSelection,
  pendingLine,
} from '../../../../lib/approvals/inbox';
import { useNow } from '../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../server/tenant-context';
import { ApprovalDetailCard } from './approval-detail';
import { CoveringBanner, DelegationBadges } from './delegation';

const numbers = new Intl.NumberFormat('en-GB');
const formatCount = (n: number) =>
  n > APPROVAL_COUNT_CAP ? `${numbers.format(APPROVAL_COUNT_CAP)}+` : numbers.format(n);

function unwrap<T>(result: ApprovalsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export interface ApprovalsViewProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  initialTab: ApprovalTab;
  initialItems: ApprovalListItem[];
  initialCounts: ApprovalCounts;
  initialSelected: string | null;
  initialDetail: ApprovalDetail | null;
  /** D-280: whom the reader covers today. */
  initialCovers: ApprovalCover[];
}

export function ApprovalsView(props: ApprovalsViewProps) {
  const { params, base, workspaceId, timeZone } = props;
  const client = useQueryClient();
  const [tab, setTab] = useState<ApprovalTab>(props.initialTab);
  const [selected, setSelected] = useState<string | null>(props.initialSelected);
  // An item opened from a link (or just decided) stays selected even when the tab does not list it.
  const pinned = useRef<string | null>(props.initialDetail?.id ?? null);

  useLiveTopic('approvals');

  const list = useQuery({
    queryKey: liveQueryKey(workspaceId, 'approvals', 'list', tab),
    queryFn: async () => unwrap(await loadApprovalsAction(params, { tab })),
    initialData: tab === props.initialTab ? props.initialItems : undefined,
  });
  const counts = useQuery({
    queryKey: liveQueryKey(workspaceId, 'approvals', 'counts'),
    queryFn: async () => unwrap(await approvalCountsAction(params)),
    initialData: props.initialCounts,
  });
  const detail = useQuery({
    queryKey: liveQueryKey(workspaceId, 'approvals', 'detail', selected),
    queryFn: async () => unwrap(await approvalDetailAction(params, selected)),
    enabled: selected !== null,
    initialData:
      selected !== null && selected === props.initialDetail?.id ? props.initialDetail : undefined,
    retry: false,
  });
  const covers = useQuery({
    queryKey: liveQueryKey(workspaceId, 'approvals', 'covers'),
    queryFn: async () => unwrap(await approvalCoversAction(params)),
    initialData: props.initialCovers,
  });

  // Items on screen: merged from each fetch, held while the list is being read.
  const [rows, setRows] = useState<InboxRow<ApprovalListItem>[]>(() =>
    props.initialItems.map((item) => ({ item, fresh: false })),
  );
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const rowsTab = useRef(tab);
  const reading = useRef({ pointer: false, focus: false });
  const [readingNow, setReadingNow] = useState(false);
  const data = list.data;

  useEffect(() => {
    if (!data) return;
    const replace = rowsTab.current !== tab;
    rowsTab.current = tab;
    setRows(mergeInbox(replace ? [] : rowsRef.current, data, readingNow, replace));
  }, [data, tab, readingNow]);

  // Keep a listed selection; otherwise the first item, unless an item was opened on purpose.
  useEffect(() => {
    if (!data || rowsTab.current !== tab) return;
    setSelected((current) => {
      if (current && current === pinned.current) return current;
      return nextSelection(data, current);
    });
  }, [data, tab]);

  const setReading = useCallback((part: 'pointer' | 'focus', value: boolean) => {
    reading.current[part] = value;
    setReadingNow(reading.current.pointer || reading.current.focus);
  }, []);

  // Mirror the tab and the selection in the URL without a navigation (shareable, reload-safe).
  useEffect(() => {
    const query = new URLSearchParams();
    if (tab !== 'pending') query.set('tab', tab);
    if (selected) query.set(APPROVAL_SHEET_PARAM, selected);
    const next = `${window.location.pathname}${query.size > 0 ? `?${query}` : ''}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [tab, selected]);

  const changeTab = (value: string) => {
    const next = value as ApprovalTab;
    if (next === tab) return;
    pinned.current = null;
    setTab(next);
    const cached = client.getQueryData<ApprovalListItem[]>(
      liveQueryKey(workspaceId, 'approvals', 'list', next),
    );
    setSelected(cached ? nextSelection(cached, null) : null);
  };

  // Below lg the detail sits under the list: a tap there brings it into view and focuses it.
  const pane = useRef<HTMLDivElement>(null);
  const reveal = useRef(false);
  const select = (id: string) => {
    pinned.current = id;
    reveal.current = window.matchMedia('(max-width: 1023.98px)').matches;
    setSelected(id);
  };
  const shownId = detail.data?.id;
  useEffect(() => {
    if (!reveal.current || shownId === undefined || shownId !== selected) return;
    reveal.current = false;
    const heading = pane.current?.querySelector<HTMLElement>('h2, h3');
    pane.current?.scrollIntoView({ block: 'start' });
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }, [shownId, selected]);

  /** After a decision: the oldest remaining pending item (prototype). */
  const decided = (id: string) => {
    pinned.current = null;
    const pending =
      client.getQueryData<ApprovalListItem[]>(
        liveQueryKey(workspaceId, 'approvals', 'list', 'pending'),
      ) ?? [];
    setSelected(nextSelection(pending, null, id));
    void client.invalidateQueries({ queryKey: liveQueryKey(workspaceId, 'approvals') });
  };

  const refresh = () =>
    void client.invalidateQueries({ queryKey: liveQueryKey(workspaceId, 'approvals') });

  const total = counts.data;
  const loadingTab = list.isFetching && !data;
  // An empty tab shows its own empty state across the full width, not a second "Select" one.
  const emptyTab =
    selected === null &&
    rowsTab.current === tab &&
    rows.length === 0 &&
    !loadingTab &&
    !(list.isError && !data);

  return (
    <>
      <PageHeader
        title="Approvals"
        description="Runs pause here when a step needs a person. Your decision is recorded on the ledger and the run resumes immediately."
      />
      <CoveringBanner covers={covers.data} />
      <div
        className={cn(
          'grid grid-cols-1 items-start gap-4',
          !emptyTab && 'lg:grid-cols-[minmax(300px,400px)_minmax(0,1fr)]',
        )}
      >
        <div className="min-w-0">
          <Tabs value={tab} onValueChange={changeTab} className="gap-0">
            <TabsList aria-label="Approvals" className="mb-4">
              {APPROVAL_TABS.map((key) => (
                <TabsTrigger key={key} value={key}>
                  {APPROVAL_TAB_LABELS[key]}
                  <TabsCount>{formatCount(total[key])}</TabsCount>
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value={tab}>
              <ApprovalList
                tab={tab}
                rows={rowsTab.current === tab ? rows : []}
                selected={selected}
                loading={loadingTab}
                failed={list.isError && !data}
                onSelect={select}
                onRetry={() => void list.refetch()}
                onReading={setReading}
              />
            </TabsContent>
          </Tabs>
        </div>
        <div
          ref={pane}
          className={cn('min-w-0 scroll-mt-20', emptyTab && 'hidden')}
          data-approval-detail-pane
        >
          {selected === null ? (
            <NoSelection />
          ) : detail.data && detail.data.id === selected ? (
            <ApprovalDetailCard
              key={selected}
              detail={detail.data}
              params={params}
              base={base}
              timeZone={timeZone}
              onDecided={decided}
              onStale={refresh}
            />
          ) : detail.isError ? (
            <EmptyState
              icon={Inbox}
              headingLevel={2}
              title="This approval could not be loaded"
              description={
                detail.error instanceof Error && detail.error.message === APPROVAL_COPY.notFound
                  ? 'It may be in another workspace, or the link is wrong.'
                  : 'Check your connection and try again.'
              }
              action={
                <Button variant="outline" onClick={() => void detail.refetch()}>
                  Try again
                </Button>
              }
            />
          ) : (
            <p
              className="flex items-center justify-center gap-2 rounded-xl border py-12 text-muted-foreground"
              role="status"
            >
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Loading approval
            </p>
          )}
        </div>
      </div>
    </>
  );
}

function NoSelection() {
  return (
    <EmptyState
      icon={Inbox}
      headingLevel={2}
      title="Select an approval"
      description="Choose an item in the list to see the context and the agent’s recommendation."
    />
  );
}

function ApprovalList({
  tab,
  rows,
  selected,
  loading,
  failed,
  onSelect,
  onRetry,
  onReading,
}: {
  tab: ApprovalTab;
  rows: InboxRow<ApprovalListItem>[];
  selected: string | null;
  loading: boolean;
  failed: boolean;
  onSelect: (id: string) => void;
  onRetry: () => void;
  onReading: (part: 'pointer' | 'focus', value: boolean) => void;
}) {
  const now = useNow(rows.length > 0, 30_000);

  // No leave or blur event comes when the list unmounts: clear the reading flags then.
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
        icon={Inbox}
        headingLevel={2}
        title="Approvals could not be loaded"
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
    if (loading) {
      return (
        <p
          className="flex items-center justify-center gap-2 py-12 text-muted-foreground"
          role="status"
        >
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Loading approvals
        </p>
      );
    }
    return tab === 'pending' ? (
      <EmptyState
        icon={CircleCheck}
        headingLevel={2}
        title="All clear"
        description="No runs are waiting for a person."
      />
    ) : (
      <EmptyState
        icon={Inbox}
        headingLevel={2}
        title="Nothing decided yet"
        description="Decisions you and your team make appear here."
      />
    );
  }

  return (
    <ul
      aria-label={tab === 'pending' ? 'Pending approvals' : 'Decided approvals'}
      className="flex flex-col gap-2 lg:max-h-[calc(100dvh-220px)] lg:overflow-y-auto lg:p-0.5"
      onPointerEnter={() => onReading('pointer', true)}
      onPointerLeave={() => onReading('pointer', false)}
      onFocus={() => onReading('focus', true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onReading('focus', false);
      }}
    >
      {rows.map(({ item, fresh }) => (
        <li key={item.id}>
          <ApprovalCard
            item={item}
            fresh={fresh}
            selected={item.id === selected}
            now={now}
            onSelect={onSelect}
          />
        </li>
      ))}
    </ul>
  );
}

function ApprovalCard({
  item,
  fresh,
  selected,
  now,
  onSelect,
}: {
  item: ApprovalListItem;
  fresh: boolean;
  selected: boolean;
  now: number;
  onSelect: (id: string) => void;
}) {
  const pending = item.status === 'pending';
  const line = [item.subject.who, item.subject.where, item.flowName]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
  return (
    <button
      type="button"
      aria-pressed={selected}
      data-approval-id={item.id}
      data-fresh={fresh || undefined}
      onClick={() => onSelect(item.id)}
      className={cn(
        'w-full rounded-lg border bg-card p-3 text-left text-card-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        selected && 'border-foreground/40 bg-accent',
        fresh && 'animate-flash motion-reduce:animate-none',
      )}
    >
      <span className="flex items-start justify-between gap-2">
        <strong className="min-w-0 truncate font-medium">{item.title}</strong>
        <span className="flex flex-none items-center gap-1">
          {item.test ? <Badge variant="outline">Test</Badge> : null}
          <ApprovalStateBadge item={item} />
        </span>
      </span>
      <span className="mt-2 block truncate text-[13px] text-muted-foreground">{line}</span>
      {pending && (item.delegatedToName || item.coveringFor) ? (
        <span className="mt-2 flex flex-wrap gap-1">
          <DelegationBadges item={item} />
        </span>
      ) : null}
      <span className="mt-2 block text-muted-foreground text-xs" suppressHydrationWarning>
        {pending ? pendingLine(item, now) : decidedLine(item, now)}
      </span>
    </button>
  );
}

/** Pending: the risk; decided: the decision (withdrawn reads "Withdrawn", D-28). */
function ApprovalStateBadge({ item }: { item: Pick<ApprovalListItem, 'status' | 'risk'> }) {
  return item.status === 'pending' ? (
    <RiskBadge risk={item.risk} />
  ) : (
    <StatusBadge status={item.status} />
  );
}
