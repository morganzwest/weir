'use client';

// Audit ledger, Entries (T1.9, FR-90..94, prototype gov-pages.md §1, D-92) and the Data subject
// requests tab (T6.2, FR-95, D-148, `?tab=dsar`) and the Retention tab (T6.3, FR-96, D-151,
// `?tab=retention`): header with Export
// view and Verify integrity, the verification result slot, search and type group filters, the
// newest-first table with seq-cursor paging, and the entry sheet. The view lives in the URL
// (shareable, back button friendly); updates use the History API, so only the list refetches.
// New entries arrive through the live stream and flash once on the newest page.

import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RetentionSnapshot } from '@weir/core';
import {
  DEFAULT_LEDGER_VIEW,
  hasLedgerFilters,
  LEDGER_TYPE_GROUPS,
  type LedgerPage,
  type LedgerTypeGroup,
  type LedgerView,
  ledgerViewToSearchParams,
  parseLedgerView,
} from '@weir/schemas';
import {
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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from '@weir/ui';
import {
  BookLock,
  ChevronLeft,
  ChevronRight,
  Download,
  Loader2,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { liveQueryKey, useLiveTopic } from '../../../../../components/live/live-provider';
import { formatLedgerTime, ledgerFooterText } from '../../../../../lib/ledger-ui';
import { PALETTE_INTENTS } from '../../../../../lib/palette';
import { usePaletteIntent } from '../../../../../lib/use-palette-intent';
import { DsarPanel } from './dsar-panel';
import {
  downloadLedgerExport,
  fetchLedgerPage,
  LedgerRequestError,
  ledgerBase,
} from './ledger-client';
import { LedgerEntrySheet } from './ledger-entry-sheet';
import { LedgerTypeBadge } from './ledger-type-badge';
import { RetentionPanel } from './retention-panel';
import { useVerifyIntegrity, VerifyResultSlot } from './verify-integrity';

const ALL_TYPES = 'all';
const SEARCH_DEBOUNCE_MS = 250;

const LEDGER_DESCRIPTION =
  'Append-only and hash-chained per workspace. Every event, agent decision, step, approval and configuration change is written here and can be independently verified.';

export interface LedgerScreenProps {
  orgSlug: string;
  workspaceId: string;
  timeZone: string;
  initialView: LedgerView;
  initialPage: LedgerPage;
  /** When the server read `initialPage` (epoch ms), so the cache knows how fresh it is. */
  renderedAt: number;
  /** The Data subject requests tab (T6.2): null hides it (no `dsar:export`). */
  privacy?: { canRedact: boolean } | null;
  /** The Retention tab (T6.3): null hides it (no `retention:write`). */
  retention?: RetentionSnapshot | null;
}

/** `?tab=dsar` opens Data subject requests; the Entries view parameters stay untouched. */
const DSAR_TAB = 'dsar';
/** `?tab=retention` opens Retention. */
const RETENTION_TAB = 'retention';

const sameList = (a: LedgerView, b: LedgerView) =>
  a.q === b.q && a.type === b.type && a.before === b.before && a.after === b.after;

/** The view in the URL, and a setter that writes it with the History API. */
function useLedgerView(): [LedgerView, (next: LedgerView, mode: 'push' | 'replace') => void] {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const view = useMemo(() => parseLedgerView(searchParams), [searchParams]);
  const setView = useCallback(
    (next: LedgerView, mode: 'push' | 'replace') => {
      const query = ledgerViewToSearchParams(next).toString();
      const url = `${pathname}${query ? `?${query}` : ''}`;
      if (mode === 'push') window.history.pushState(null, '', url);
      else window.history.replaceState(null, '', url);
    },
    [pathname],
  );
  return [view, setView];
}

export function LedgerScreen({
  orgSlug,
  workspaceId,
  timeZone,
  initialView,
  initialPage,
  renderedAt,
  privacy = null,
  retention = null,
}: LedgerScreenProps) {
  const base = ledgerBase(orgSlug, workspaceId);
  const workspaceBase = base.slice(0, -'/ledger'.length);
  const [view, setView] = useLedgerView();
  const client = useQueryClient();

  // Live: every ledger entry refreshes the queries under ['ws', id, 'ledger'] (D-91).
  useLiveTopic('ledger');

  const listView = { ...view, entry: null };
  const list = useQuery({
    queryKey: liveQueryKey(workspaceId, 'ledger', 'list', listView),
    queryFn: ({ signal }) => fetchLedgerPage(base, listView, signal),
    placeholderData: keepPreviousData,
    ...(sameList(view, initialView)
      ? { initialData: initialPage, initialDataUpdatedAt: renderedAt }
      : {}),
    staleTime: 15_000,
  });
  const page = list.data ?? initialPage;

  // Search box: typed text is pushed to the URL after a short pause; outside changes (Clear, a
  // correlation link, back button) flow back into the box.
  const [query, setQuery] = useState(view.q);
  const committedQuery = useRef(view.q);
  useEffect(() => {
    if (view.q !== committedQuery.current) {
      committedQuery.current = view.q;
      setQuery(view.q);
    }
  }, [view.q]);
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === committedQuery.current) return;
    const timer = window.setTimeout(() => {
      committedQuery.current = trimmed;
      setView({ ...view, q: trimmed, before: null, after: null }, 'replace');
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, view, setView]);

  // New rows flash once on the newest page; never on the first render or on older pages.
  const newestSeen = useRef<number | null>(null);
  const top = page.entries[0]?.seq ?? null;
  const onNewestPage = page.before === null && page.after === null;
  const flashAbove = useRef<number | null>(null);
  if (onNewestPage && top !== null && top !== newestSeen.current) {
    flashAbove.current = newestSeen.current;
    newestSeen.current = Math.max(top, newestSeen.current ?? 0);
  }

  const verify = useVerifyIntegrity(base, () => {
    void client.invalidateQueries({ queryKey: liveQueryKey(workspaceId, 'ledger') });
  });
  const running = verify.state.status === 'running';
  // "Verify ledger integrity" from the command palette (T6.5).
  usePaletteIntent(PALETTE_INTENTS.verify, () => void verify.start());

  const openEntry = (seq: number) => setView({ ...view, entry: seq }, 'push');
  const closeEntry = () => setView({ ...view, entry: null }, 'replace');
  const pageTo = (patch: Pick<LedgerView, 'before' | 'after'>) => {
    setView({ ...view, ...patch, entry: null }, 'push');
    window.scrollTo({ top: 0 });
  };
  const filters = hasLedgerFilters(view);
  const clearFilters = () => {
    committedQuery.current = '';
    setQuery('');
    setView({ ...DEFAULT_LEDGER_VIEW }, 'replace');
  };

  // Export view: the success toast only once the server accepted (prototype "Export started").
  const [exporting, setExporting] = useState(false);
  const exportView = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await downloadLedgerExport(base, view, () =>
        toast.success('Export started', {
          description: 'The current view downloads as JSON Lines, one entry per line.',
        }),
      );
    } catch (error) {
      toast.error('Could not export the view', {
        description:
          error instanceof LedgerRequestError
            ? error.detail
            : 'Check your connection and try again.',
      });
    } finally {
      setExporting(false);
    }
  };

  // Tabs (T6.2, T6.3): Entries and, for owners and admins, Data subject requests and Retention.
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const requested = searchParams.get('tab');
  const tab =
    privacy && requested === DSAR_TAB
      ? DSAR_TAB
      : retention && requested === RETENTION_TAB
        ? RETENTION_TAB
        : 'entries';
  const changeTab = (next: string) => {
    const query = new URLSearchParams(ledgerViewToSearchParams(view));
    if (next === DSAR_TAB || next === RETENTION_TAB) query.set('tab', next);
    window.history.pushState(null, '', `${pathname}${query.size ? `?${query}` : ''}`);
  };

  // A Newer page that reached the head came back as the newest page: drop the cursor from the
  // URL so the page follows new entries again.
  useEffect(() => {
    if (view.after !== null && !list.isPlaceholderData && list.data && list.data.after === null) {
      const next = { ...view, after: null };
      client.setQueryData(
        liveQueryKey(workspaceId, 'ledger', 'list', { ...next, entry: null }),
        list.data,
      );
      setView(next, 'replace');
    }
  }, [view, list.data, list.isPlaceholderData, setView, client, workspaceId]);

  return (
    <>
      <PageHeader
        title="Audit ledger"
        description={LEDGER_DESCRIPTION}
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => void exportView()}
              disabled={exporting}
              aria-disabled={exporting}
            >
              {exporting ? (
                <Loader2 aria-hidden="true" className="animate-spin" />
              ) : (
                <Download aria-hidden="true" />
              )}
              Export view
            </Button>
            <Button type="button" onClick={() => void verify.start()} disabled={running}>
              <ShieldCheck aria-hidden="true" />
              Verify integrity
            </Button>
          </>
        }
      />

      <VerifyResultSlot
        state={verify.state}
        timeZone={timeZone}
        onDismiss={verify.dismiss}
        onOpenEntry={openEntry}
      />

      <Tabs value={tab} onValueChange={changeTab} className="gap-4">
        {(privacy || retention) && (
          <TabsList variant="underline" aria-label="Audit ledger">
            <TabsTrigger value="entries">Entries</TabsTrigger>
            {privacy && <TabsTrigger value={DSAR_TAB}>Data subject requests</TabsTrigger>}
            {retention && <TabsTrigger value={RETENTION_TAB}>Retention</TabsTrigger>}
          </TabsList>
        )}
        <TabsContent value="entries">
          <search className="mb-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[200px] max-w-[380px] flex-1">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search summary, correlation, subject or hash"
                aria-label="Search ledger"
                maxLength={200}
                className="pl-8"
              />
            </div>
            <Select
              value={view.type ?? ALL_TYPES}
              onValueChange={(value) =>
                setView(
                  {
                    ...view,
                    type: value === ALL_TYPES ? null : (value as LedgerTypeGroup),
                    before: null,
                    after: null,
                    entry: null,
                  },
                  'replace',
                )
              }
            >
              <SelectTrigger aria-label="Entry type" className="w-auto min-w-[170px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_TYPES}>All entry types</SelectItem>
                {LEDGER_TYPE_GROUPS.map((group) => (
                  <SelectItem key={group.key} value={group.key}>
                    {group.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {filters && (
              <Button type="button" variant="ghost" size="sm" onClick={clearFilters}>
                <X aria-hidden="true" />
                Clear
              </Button>
            )}
          </search>

          {list.isError && !list.isFetching ? (
            // A failed read must not leave an older page on screen as if the filter applied.
            <EmptyState
              icon={BookLock}
              headingLevel={2}
              title="Entries could not be loaded"
              description="Check your connection and try again."
              action={
                <Button variant="outline" onClick={() => void list.refetch()}>
                  Try again
                </Button>
              }
            />
          ) : page.entries.length === 0 ? (
            filters ? (
              <EmptyState
                icon={Search}
                headingLevel={2}
                title="No entries match"
                description="Try a different search or type."
                action={
                  <Button variant="outline" onClick={clearFilters}>
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={BookLock}
                headingLevel={2}
                title="No entries yet"
                description="Events, agent decisions, steps, approvals and configuration changes are recorded here as they happen."
              />
            )
          ) : (
            <>
              <div aria-busy={list.isFetching && list.isPlaceholderData}>
                <Table aria-label="Ledger entries">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[72px] text-right">#</TableHead>
                      <TableHead className="w-[88px] max-sm:hidden">Time</TableHead>
                      <TableHead className="max-sm:hidden">Type</TableHead>
                      <TableHead className="max-sm:hidden">Actor</TableHead>
                      <TableHead>Summary</TableHead>
                      <TableHead className="max-sm:hidden">Hash</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {page.entries.map((entry) => {
                      const fresh =
                        onNewestPage &&
                        flashAbove.current !== null &&
                        entry.seq > flashAbove.current;
                      return (
                        <TableRow
                          key={entry.seq}
                          data-seq={entry.seq}
                          onClick={() => openEntry(entry.seq)}
                          className={cn(
                            'cursor-pointer',
                            fresh && 'animate-flash motion-reduce:animate-none',
                          )}
                        >
                          <TableCell className="text-right font-mono text-xs tabular-nums">
                            {entry.seq}
                          </TableCell>
                          <TableCell className="whitespace-nowrap font-mono text-xs max-sm:hidden">
                            <time dateTime={entry.ts}>{formatLedgerTime(entry.ts, timeZone)}</time>
                          </TableCell>
                          <TableCell className="max-sm:hidden">
                            <LedgerTypeBadge type={entry.type} />
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-[13px] max-sm:hidden">
                            {entry.actor.label}
                          </TableCell>
                          <TableCell className="whitespace-normal text-[13px] sm:min-w-[180px]">
                            {/* Narrow screens: the type sits above the summary so it stays in view. */}
                            <span className="mb-1 block sm:hidden">
                              <LedgerTypeBadge type={entry.type} />
                            </span>
                            <button
                              type="button"
                              className="cursor-pointer rounded-sm text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                              onClick={(event) => {
                                event.stopPropagation();
                                openEntry(entry.seq);
                              }}
                            >
                              {entry.summary}
                            </button>
                            {entry.redacted && (
                              <Badge variant="info" className="ml-1.5">
                                redacted
                              </Badge>
                            )}
                          </TableCell>
                          <TableCell className="whitespace-nowrap font-mono text-muted-foreground text-xs max-sm:hidden">
                            <span title={entry.hash}>{entry.hash.slice(0, 10)}…</span>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <span className="text-[13px] text-muted-foreground" aria-live="polite">
                  {ledgerFooterText(page)}
                </span>
                <nav aria-label="Ledger pages" className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!page.hasNewer}
                    onClick={() => {
                      const first = page.entries[0]?.seq;
                      if (first !== undefined) pageTo({ before: null, after: first });
                    }}
                  >
                    <ChevronLeft aria-hidden="true" />
                    Newer
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!page.hasOlder}
                    onClick={() => {
                      const last = page.entries.at(-1)?.seq;
                      if (last !== undefined) pageTo({ before: last, after: null });
                    }}
                  >
                    Older
                    <ChevronRight aria-hidden="true" />
                  </Button>
                </nav>
              </div>
            </>
          )}
        </TabsContent>
        {privacy && (
          <TabsContent value={DSAR_TAB}>
            <DsarPanel
              orgSlug={orgSlug}
              workspaceId={workspaceId}
              workspaceBase={workspaceBase}
              timeZone={timeZone}
              canRedact={privacy.canRedact}
              onVerify={() => void verify.start()}
            />
          </TabsContent>
        )}
        {retention && (
          <TabsContent value={RETENTION_TAB}>
            <RetentionPanel orgSlug={orgSlug} workspaceId={workspaceId} initial={retention} />
          </TabsContent>
        )}
      </Tabs>

      <LedgerEntrySheet
        seq={view.entry}
        base={base}
        workspaceBase={workspaceBase}
        workspaceId={workspaceId}
        timeZone={timeZone}
        onClose={closeEntry}
        onCorrelation={(correlationId) =>
          setView({ ...DEFAULT_LEDGER_VIEW, q: correlationId }, 'push')
        }
      />
    </>
  );
}
