'use client';

// The Knowledge page (T3.6, prototype agents-pages §6, D-121): the workspace's sources with their
// status, a progress bar while indexing, chunk counts, the agents that read them and when they
// were last indexed; each row opens to its files with status and the reason a file failed. Roles
// with `knowledge:write` add uploads, re-index and remove (typed confirmation). Live: progress
// touches and `knowledge.*` ledger entries on the `knowledge` topic refetch the rows; a source
// that finishes indexing raises a toast. New rows flash once and rows hold still under the
// pointer (CONVENTIONS §10.2). The "Test retrieval" card (T3.7) shows the chunks an agent would
// get; "Search this source" in a row's menu (every member) scopes it to that source. A source
// indexed with another embedding model than today's shows "Re-index needed" (D-128). A SharePoint
// source (D-250) also shows its sync (Syncing, Sync failed), its sync details when open, and
// "Sync now" in its menu.

import { useQuery } from '@tanstack/react-query';
import {
  embeddingProviderLabel,
  KNOWLEDGE_COPY,
  type KnowledgeEmbeddingView,
  type KnowledgeSourceRow,
  RETRIEVAL_COPY,
  SHAREPOINT_COPY,
} from '@weir/schemas';
import {
  Badge,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  PageHeader,
  Progress,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  toast,
} from '@weir/ui';
import {
  BookOpen,
  Bot,
  ChevronRight,
  Ellipsis,
  FolderSync,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  TextSearch,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  type KnowledgeActionResult,
  knowledgeEmbeddingAction,
  knowledgeRowsAction,
  reindexKnowledgeSourceAction,
  syncKnowledgeSourceNowAction,
  testLiveKnowledgeSourceAction,
} from '../../../../actions/knowledge';
import { Ago } from '../../../../components/ago';
import { type LiveSignal, useLiveTopic } from '../../../../components/live/live-provider';
import { ProviderSettingsText } from '../../../../components/provider-settings-text';
import { formatNumber } from '../../../../lib/events/format';
import { syncBadge } from '../../../../lib/knowledge/sharepoint';
import type { TenantParams } from '../../../../server/tenant-context';
import { useHeldRows } from '../contracts/_components/use-held-rows';
import { AddSourceDialog } from './_components/add-source-dialog';
import { EmbeddingCard } from './_components/embedding-card';
import { fileSize } from './_components/format';
import { KeyRefusedAlert } from './_components/key-refused-alert';
import { RemoveSourceDialog } from './_components/remove-source-dialog';
import { SharepointSyncDetails } from './_components/sharepoint-sync-details';
import { ALL_SOURCES, TestRetrievalCard } from './_components/test-retrieval-card';

function unwrap<T>(result: KnowledgeActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

const LIVE_COALESCE_MS = 300;

function subLine(source: KnowledgeSourceRow): string {
  const docs = `${formatNumber(source.docCount)} ${source.docCount === 1 ? 'document' : 'documents'}`;
  if (source.kind === 'live') return `Live tool: ${source.plugin ?? 'Unknown'}`;
  if (source.kind === 'plugin') return `Plug-in: ${source.plugin ?? 'Unknown'} · ${docs}`;
  return `Upload · ${docs}`;
}

/** The time "now" for relative times, refreshed each minute; fixed during hydration. */
function useNow(): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

export function KnowledgeView({
  params,
  workspaceId,
  canWrite,
  canManageProviders,
  initialRows,
  initialEmbedding,
  timeZone,
}: {
  params: TenantParams;
  workspaceId: string;
  canWrite: boolean;
  canManageProviders: boolean;
  initialRows: KnowledgeSourceRow[];
  initialEmbedding: KnowledgeEmbeddingView;
  /** The organisation's time zone, for the full time on hover. */
  timeZone: string;
}) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<KnowledgeSourceRow | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [scope, setScope] = useState<string>(ALL_SOURCES);
  const [focusRequest, setFocusRequest] = useState(0);
  // "Search this source" moves focus to the question, so the menu must not take it back.
  const searching = useRef(false);
  const now = useNow();
  const rows = useQuery({
    queryKey: ['ws', workspaceId, 'knowledge', 'rows'],
    queryFn: async () => unwrap(await knowledgeRowsAction(params)),
    initialData: initialRows,
  });
  const embedding = useQuery({
    queryKey: ['ws', workspaceId, 'knowledge', 'embedding'],
    queryFn: async () => unwrap(await knowledgeEmbeddingAction(params)),
    initialData: initialEmbedding,
  });

  // Live: progress arrives as frequent touches, so refetches are coalesced.
  const refetchRows = rows.refetch;
  const timer = useRef<number | null>(null);
  const refreshSoon = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void refetchRows();
    }, LIVE_COALESCE_MS);
  }, [refetchRows]);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  useLiveTopic('knowledge', undefined, {
    invalidate: false,
    onSignal: (signal: LiveSignal) => {
      if (signal.kind === 'stale' || signal.kind === 'touch' || signal.kind === 'message') {
        refreshSoon();
      }
    },
  });

  // "Indexing complete" or "Indexing failed" once per source that finishes while the page is open.
  const statuses = useRef(new Map(initialRows.map((r) => [r.id, r.status])));
  useEffect(() => {
    for (const row of rows.data) {
      const before = statuses.current.get(row.id);
      statuses.current.set(row.id, row.status);
      if (before !== 'indexing') continue;
      if (row.status === 'indexed') {
        toast.success(KNOWLEDGE_COPY.indexingComplete, {
          description: `${row.name}: ${formatNumber(row.chunkCount)} chunks`,
        });
      } else if (row.status === 'failed') {
        toast.error(KNOWLEDGE_COPY.indexingFailed, {
          description: `${row.name}: no file could be indexed.`,
        });
      }
    }
  }, [rows.data]);

  const held = useHeldRows(rows.data, (row) => row.id);

  const reindex = async (source: KnowledgeSourceRow) => {
    const result = await reindexKnowledgeSourceAction(params, source.id).catch(() => null);
    if (result?.ok) {
      statuses.current.set(source.id, 'indexing');
      toast.info(KNOWLEDGE_COPY.reindexing, { description: source.name });
      void refetchRows();
    } else {
      toast.error('The source was not re-indexed', {
        description: result?.error ?? 'Something went wrong. Try again in a moment.',
      });
    }
  };

  // SharePoint sources (D-250): queues a sync at once and restarts a schedule a failure stopped.
  const syncNow = async (source: KnowledgeSourceRow) => {
    const result = await syncKnowledgeSourceNowAction(params, source.id).catch(() => null);
    if (result?.ok) {
      toast.info(
        result.value.queued ? SHAREPOINT_COPY.syncQueued : SHAREPOINT_COPY.syncAlreadyQueued,
        { description: source.name },
      );
      void refetchRows();
    } else {
      toast.error('The source was not synced', {
        description: result?.error ?? 'Something went wrong. Try again in a moment.',
      });
    }
  };

  // Live sources (D-22, D-190): checks the connector, record and key without reading a record.
  const testConnection = async (source: KnowledgeSourceRow) => {
    const result = await testLiveKnowledgeSourceAction(params, source.id).catch(() => null);
    if (!result) {
      toast.error(KNOWLEDGE_COPY.connectionFailed, {
        description: 'Something went wrong. Try again in a moment.',
      });
    } else if (!result.ok) {
      toast.error(KNOWLEDGE_COPY.connectionFailed, { description: result.error });
    } else if (!result.value.healthy) {
      toast.error(KNOWLEDGE_COPY.connectionFailed, { description: result.value.reason });
    } else {
      toast.success(KNOWLEDGE_COPY.connectionHealthy, {
        description: KNOWLEDGE_COPY.connectionHealthyDetail(
          result.value.plugin,
          result.value.object,
        ),
      });
    }
  };

  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // R5, D-213: the last pass of a source failed because the embedding provider refused the key.
  const keyRefused = rows.data.some((r) =>
    r.documents.some((d) => d.error === 'embedding_key_refused'),
  );
  const embeddingProvider = embedding.data.effective
    ? embeddingProviderLabel(embedding.data.effective.provider)
    : null;
  const base = `/${params.org}/${params.ws}`;

  const addButton = (
    <Button onClick={() => setAdding(true)}>
      <Plus aria-hidden="true" />
      {KNOWLEDGE_COPY.addSource}
    </Button>
  );

  return (
    <>
      <PageHeader
        title={KNOWLEDGE_COPY.title}
        description={KNOWLEDGE_COPY.description}
        actions={canWrite ? addButton : undefined}
      />
      {keyRefused ? <KeyRefusedAlert provider={embeddingProvider} base={base} /> : null}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          {held.rows.length === 0 ? (
            <EmptyState
              icon={BookOpen}
              headingLevel={2}
              title={KNOWLEDGE_COPY.emptyTitle}
              description={KNOWLEDGE_COPY.emptyText}
              action={canWrite ? addButton : undefined}
            />
          ) : (
            <Table
              aria-label="Knowledge sources"
              onPointerEnter={() => held.setReading('pointer', true)}
              onPointerLeave={() => held.setReading('pointer', false)}
              onFocus={() => held.setReading('focus', true)}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  held.setReading('focus', false);
                }
              }}
            >
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Source</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Chunks</TableHead>
                  <TableHead className="hidden sm:table-cell">Used by</TableHead>
                  <TableHead className="hidden sm:table-cell">Updated</TableHead>
                  <TableHead className="w-10">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {held.rows.map(({ item, fresh }) => {
                  const expanded = open.has(item.id);
                  const filesId = `files-${item.id}`;
                  const sync = syncBadge(item.sync);
                  return (
                    <Fragment key={item.id}>
                      <TableRow
                        data-source-id={item.id}
                        data-fresh={fresh || undefined}
                        className={cn(fresh && 'animate-flash motion-reduce:animate-none')}
                      >
                        {/* Below sm the source takes the free width and truncates (`w-full max-w-0`). */}
                        <TableCell className="max-sm:w-full max-sm:max-w-0 sm:max-w-[340px]">
                          <button
                            type="button"
                            onClick={() => toggle(item.id)}
                            aria-expanded={expanded}
                            aria-controls={filesId}
                            className="flex max-w-full items-start gap-1.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                          >
                            <ChevronRight
                              aria-hidden="true"
                              className={cn(
                                'mt-0.5 size-4 flex-none text-muted-foreground transition-transform motion-reduce:transition-none',
                                expanded && 'rotate-90',
                              )}
                            />
                            <span className="min-w-0">
                              <span className="block truncate font-medium" title={item.name}>
                                {item.name}
                              </span>
                              <span className="block truncate text-muted-foreground text-xs">
                                {subLine(item)}
                              </span>
                            </span>
                          </button>
                          {item.status === 'indexing' ? (
                            <Progress
                              value={item.progress}
                              className="mt-1.5 h-1"
                              aria-label={`${item.name} indexing progress`}
                            />
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <span className="flex flex-wrap items-center gap-1">
                            <StatusBadge status={item.status} />
                            {sync ? <StatusBadge status={sync.status} label={sync.label} /> : null}
                            {item.failedCount > 0 && item.status !== 'indexing' ? (
                              <Badge variant="warning">
                                {item.failedCount} {item.failedCount === 1 ? 'file' : 'files'} not
                                indexed
                              </Badge>
                            ) : null}
                            {item.needsReindex ? (
                              <Badge
                                variant="warning"
                                title={
                                  item.keywordOnly
                                    ? KNOWLEDGE_COPY.needsReindexKeywordHint
                                    : KNOWLEDGE_COPY.needsReindexHint
                                }
                              >
                                <TriangleAlert aria-hidden="true" />
                                {KNOWLEDGE_COPY.needsReindex}
                                <span className="sr-only">
                                  .{' '}
                                  {item.keywordOnly
                                    ? KNOWLEDGE_COPY.needsReindexKeywordHint
                                    : KNOWLEDGE_COPY.needsReindexHint}
                                </span>
                              </Badge>
                            ) : item.keywordOnly && item.status === 'indexed' ? (
                              <Badge variant="info" title={KNOWLEDGE_COPY.keywordOnlyHint}>
                                <TextSearch aria-hidden="true" />
                                {KNOWLEDGE_COPY.keywordOnly}
                                <span className="sr-only">. {KNOWLEDGE_COPY.keywordOnlyHint}</span>
                              </Badge>
                            ) : null}
                          </span>
                        </TableCell>
                        <TableCell className="hidden text-right tabular-nums sm:table-cell">
                          {item.kind === 'live' ||
                          (item.chunkCount === 0 && item.status !== 'indexed')
                            ? '–'
                            : formatNumber(item.chunkCount)}
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">
                          {item.usedBy.length > 0 ? (
                            <span className="flex max-w-[240px] flex-wrap gap-1">
                              {item.usedBy.map((agent) => (
                                <Badge key={agent.id} variant="agent" title={agent.name}>
                                  <Bot aria-hidden="true" />
                                  <span className="max-w-[140px] truncate">{agent.name}</span>
                                </Badge>
                              ))}
                            </span>
                          ) : (
                            <span className="text-[13px] text-muted-foreground">No agents</span>
                          )}
                        </TableCell>
                        <TableCell className="hidden text-[13px] text-muted-foreground sm:table-cell">
                          {now === null ? null : (
                            <Ago iso={item.updatedAt} now={now} timeZone={timeZone} />
                          )}
                        </TableCell>
                        <TableCell className="w-10 text-right">
                          {canWrite || (item.kind !== 'live' && item.chunkCount > 0) ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  aria-label={`Actions for ${item.name}`}
                                >
                                  <Ellipsis aria-hidden="true" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent
                                align="end"
                                className="w-48"
                                onCloseAutoFocus={(e) => {
                                  if (!searching.current) return;
                                  searching.current = false;
                                  e.preventDefault();
                                }}
                              >
                                {canWrite && item.sync ? (
                                  <DropdownMenuItem onSelect={() => void syncNow(item)}>
                                    <FolderSync aria-hidden="true" />
                                    {SHAREPOINT_COPY.syncNow}
                                  </DropdownMenuItem>
                                ) : null}
                                {canWrite && (item.kind === 'upload' || item.sync) ? (
                                  <DropdownMenuItem onSelect={() => void reindex(item)}>
                                    <RefreshCw aria-hidden="true" />
                                    Re-index now
                                  </DropdownMenuItem>
                                ) : null}
                                {canWrite && item.kind === 'live' ? (
                                  <DropdownMenuItem onSelect={() => void testConnection(item)}>
                                    <PlugZap aria-hidden="true" />
                                    {KNOWLEDGE_COPY.testConnection}
                                  </DropdownMenuItem>
                                ) : null}
                                {item.kind !== 'live' && item.chunkCount > 0 ? (
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      searching.current = true;
                                      setScope(item.id);
                                      setFocusRequest((n) => n + 1);
                                    }}
                                  >
                                    <Search aria-hidden="true" />
                                    {RETRIEVAL_COPY.searchThisSource}
                                  </DropdownMenuItem>
                                ) : null}
                                {canWrite ? (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      variant="destructive"
                                      onSelect={() => setRemoving(item)}
                                    >
                                      <Trash2 aria-hidden="true" />
                                      Remove
                                    </DropdownMenuItem>
                                  </>
                                ) : null}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : null}
                        </TableCell>
                      </TableRow>
                      {expanded ? (
                        <TableRow id={filesId} className="bg-muted/40 hover:bg-muted/40">
                          <TableCell colSpan={6} className="py-2">
                            {item.sync ? (
                              <SharepointSyncDetails
                                sync={item.sync}
                                now={now}
                                timeZone={timeZone}
                              />
                            ) : null}
                            {item.sync && item.documents.length === 0 ? (
                              <p className="pl-6 text-[13px] text-muted-foreground">
                                {item.sync.lastSyncedAt === null
                                  ? 'Files appear here as the first sync reads them.'
                                  : 'No files in what this source reads.'}
                              </p>
                            ) : null}
                            <ul aria-label={`Files in ${item.name}`} className="grid gap-1.5 pl-6">
                              {item.documents.map((doc) => (
                                <li
                                  key={doc.id}
                                  className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]"
                                >
                                  <span className="min-w-0 max-w-full truncate">
                                    {doc.fileName}
                                  </span>
                                  <span className="text-muted-foreground tabular-nums">
                                    {fileSize(doc.sizeBytes)}
                                  </span>
                                  <StatusBadge status={doc.status} />
                                  {doc.status === 'indexed' ? (
                                    <span className="text-muted-foreground">
                                      {formatNumber(doc.chunkCount)} chunks
                                    </span>
                                  ) : null}
                                  {doc.error ? (
                                    <span className="text-danger">
                                      <ProviderSettingsText
                                        text={KNOWLEDGE_COPY.documentErrors[doc.error]}
                                        base={base}
                                      />
                                    </span>
                                  ) : null}
                                </li>
                              ))}
                            </ul>
                          </TableCell>
                        </TableRow>
                      ) : null}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>
        <aside aria-label="Knowledge settings" className="grid content-start gap-4">
          <TestRetrievalCard
            params={params}
            workspaceId={workspaceId}
            sources={rows.data}
            scope={scope}
            onScopeChange={setScope}
            focusRequest={focusRequest}
          />
          <EmbeddingCard
            key={`${embedding.data.setting?.provider ?? 'auto'}/${embedding.data.setting?.model ?? ''}`}
            view={embedding.data}
            params={params}
            canManage={canManageProviders}
            keyRefused={keyRefused}
            base={base}
            onSaved={() => void embedding.refetch()}
          />
        </aside>
      </div>
      {canWrite ? (
        <>
          <AddSourceDialog
            open={adding}
            onOpenChange={setAdding}
            params={params}
            onAdded={(source) => {
              statuses.current.set(source.id, 'indexing');
              if (source.kind === 'plugin') {
                toast.success(SHAREPOINT_COPY.connected, {
                  description: `${source.name}. ${SHAREPOINT_COPY.connectedDetail}`,
                });
              } else {
                toast.success(KNOWLEDGE_COPY.added, {
                  description: `${source.name}. ${KNOWLEDGE_COPY.addedDetail}`,
                });
              }
              void refetchRows();
            }}
          />
          <RemoveSourceDialog
            source={removing}
            onOpenChange={(next) => !next && setRemoving(null)}
            params={params}
            onRemoved={(name) => {
              toast.success(KNOWLEDGE_COPY.removed, { description: name });
              void refetchRows();
            }}
          />
        </>
      ) : null}
    </>
  );
}
