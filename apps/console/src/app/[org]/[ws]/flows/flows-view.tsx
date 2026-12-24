'use client';

// The Flows page (T5.5, prototype build-pages §2, FR-60, FR-69, D-152): status tabs with counts,
// search, the table (trigger, status and live version, runs in the last 24 hours, success rate,
// last update) and the row menu (open, view runs, duplicate, pause or resume, delete). Live: flow
// entries on the ledger and run updates refetch the rows, coalesced to one refetch per second.

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { FlowListRow, FlowListRows, NewFlowTriggerOptions } from '@weir/core';
import type { FlowListFilter } from '@weir/schemas';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  PageHeader,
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
import { Copy, Ellipsis, Pause, Play, Plus, Search, Trash2, Workflow } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { duplicateFlowAction, listFlowRowsAction } from '../../../../actions/flows';
import { Ago } from '../../../../components/ago';
import { type LiveSignal, useLiveTopic } from '../../../../components/live/live-provider';
import { formatCount, formatNumber } from '../../../../lib/events/format';
import type { NewFlowContractOption } from '../../../../lib/flow-builder/new-flow';
import { TRIGGER_ICONS } from '../../../../lib/flow-builder/trigger-icons';
import { PALETTE_INTENTS } from '../../../../lib/palette';
import { useNow } from '../../../../lib/runs/use-now';
import { usePaletteIntent } from '../../../../lib/use-palette-intent';
import type { TenantParams } from '../../../../server/tenant-context';
import {
  DeleteFlowDialog,
  type FlowRef,
  NewFlowDialog,
  PauseFlowDialog,
} from './_components/flow-dialogs';

const TABS: readonly { value: FlowListFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'paused', label: 'Paused' },
  { value: 'draft', label: 'Draft' },
];

const REFRESH_MS = 1_000;

export function FlowsView({
  params,
  base,
  workspaceId,
  canWrite,
  initial,
  contracts,
  firstAgentId,
  triggerOptions,
  workspaceName,
  timeZone,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  canWrite: boolean;
  initial: FlowListRows;
  contracts: readonly NewFlowContractOption[];
  firstAgentId: string | null;
  triggerOptions: NewFlowTriggerOptions;
  workspaceName: string;
  timeZone: string;
}) {
  const router = useRouter();
  const [status, setStatus] = useState<FlowListFilter>('all');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  // `?new={contractId}` ("New flow" after creating a contract) presets the contract trigger.
  const [presetContractId, setPresetContractId] = useState<string | null>(null);
  const [pausing, setPausing] = useState<{ flow: FlowRef; pause: boolean } | null>(null);
  const [deleting, setDeleting] = useState<FlowRef | null>(null);
  const now = useNow(true, 30_000);
  // "Create a flow" from the command palette (T6.5).
  usePaletteIntent(PALETTE_INTENTS.create, (value) => {
    if (!canWrite) return;
    setPresetContractId(value.startsWith('ctr_') ? value : null);
    setCreating(true);
  });

  // Search waits for a pause in typing.
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(t);
  }, [search]);

  const rows = useQuery({
    queryKey: ['ws', workspaceId, 'flows', 'rows', status, query],
    queryFn: async () => {
      const result = await listFlowRowsAction(params, { status, search: query });
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    initialData: status === 'all' && query === '' ? initial : undefined,
    placeholderData: keepPreviousData,
  });
  const refetch = rows.refetch;
  const timer = useRef<number | null>(null);
  const refreshSoon = () => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void refetch();
    }, REFRESH_MS);
  };
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const onSignal = (signal: LiveSignal) => {
    if (signal.kind === 'stale') refreshSoon();
    else if (signal.kind === 'message' && signal.message.subject.kind === 'flow') refreshSoon();
  };
  useLiveTopic('ledger', undefined, { invalidate: false, onSignal });
  useLiveTopic('runs', undefined, { invalidate: false, onSignal: () => refreshSoon() });

  const data = rows.data ?? initial;
  const flows = data.flows;
  const filtered = status !== 'all' || query !== '';
  const open = (id: string) => router.push(`${base}/flows/${encodeURIComponent(id)}`);

  const duplicate = async (flow: FlowListRow) => {
    const result = await duplicateFlowAction(params, flow.id);
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success('Flow duplicated', { description: 'Opened as a draft.' });
    open(result.value.id);
  };

  const newFlow = (
    <Button onClick={() => setCreating(true)}>
      <Plus aria-hidden="true" />
      New flow
    </Button>
  );

  return (
    <>
      <PageHeader
        title="Flows"
        description="Automations that run when an event or contract call arrives. Build them on the canvas; the Code view shows each one as TypeScript."
        actions={canWrite ? newFlow : undefined}
      />
      <Tabs value={status} onValueChange={(v) => setStatus(v as FlowListFilter)} className="gap-0">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <TabsList aria-label="Status" className="min-w-0">
            {TABS.map((tab) => (
              <TabsTrigger key={tab.value} value={tab.value} className="max-[420px]:px-2">
                {tab.label}
                <TabsCount>{formatCount(data.counts[tab.value])}</TabsCount>
              </TabsTrigger>
            ))}
          </TabsList>
          <div className="relative min-w-[200px] max-w-[300px] flex-1">
            <Search
              aria-hidden="true"
              className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-3 size-4 text-muted-foreground"
            />
            <Input
              type="search"
              className="pl-9"
              placeholder="Search flows"
              aria-label="Search flows"
              value={search}
              maxLength={200}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <TabsContent value={status}>
          {flows.length === 0 ? (
            filtered ? (
              <EmptyState
                icon={Search}
                headingLevel={2}
                title="No flows match"
                description="Try another search or status."
              />
            ) : (
              <EmptyState
                icon={Workflow}
                headingLevel={2}
                title="No flows yet"
                description="A flow is a durable sequence of low-code, code, agent and human steps that starts from an event or a contract call."
                action={
                  canWrite ? (
                    <Button onClick={() => setCreating(true)}>
                      <Plus aria-hidden="true" />
                      Create your first flow
                    </Button>
                  ) : undefined
                }
              />
            )
          ) : (
            <Table aria-label="Flows">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  {/* The Flow column takes the room left and truncates, so the row fits at any width. */}
                  <TableHead className="w-full">Flow</TableHead>
                  <TableHead className="hidden sm:table-cell">Trigger</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Runs 24h</TableHead>
                  <TableHead className="hidden text-right sm:table-cell">Success</TableHead>
                  <TableHead className="hidden sm:table-cell">Updated</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {flows.map((flow) => {
                  const href = `${base}/flows/${encodeURIComponent(flow.id)}`;
                  const Icon = TRIGGER_ICONS[flow.trigger.kind];
                  const { stats } = flow;
                  return (
                    <TableRow
                      key={flow.id}
                      data-flow-id={flow.id}
                      className="cursor-pointer"
                      onClick={() => open(flow.id)}
                    >
                      <TableCell className="max-w-0 min-w-[140px]">
                        <Link
                          href={href}
                          onClick={(e) => e.stopPropagation()}
                          title={flow.name}
                          className="block truncate rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                        >
                          {flow.name}
                        </Link>
                        {flow.description ? (
                          <div
                            title={flow.description}
                            className="truncate text-muted-foreground text-xs"
                          >
                            {flow.description}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        <span className="flex items-center gap-1.5">
                          <Icon
                            aria-hidden="true"
                            className="size-3.5 flex-none text-muted-foreground"
                          />
                          <code
                            title={flow.trigger.name || undefined}
                            className="max-w-[180px] truncate font-mono text-[12.5px]"
                          >
                            {flow.trigger.name || '–'}
                          </code>
                        </span>
                      </TableCell>
                      <TableCell>
                        <span className="inline-flex items-center gap-1 whitespace-nowrap">
                          <StatusBadge status={flow.status} />
                          {flow.currentVersion ? (
                            <span className="text-muted-foreground text-xs">
                              v{flow.currentVersion}
                            </span>
                          ) : null}
                        </span>
                      </TableCell>
                      <TableCell className="hidden text-right tabular-nums sm:table-cell">
                        {formatNumber(stats.runs24h)}
                        {stats.active > 0 ? (
                          <span className="text-muted-foreground">
                            {' '}
                            ({formatNumber(stats.active)} live)
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="hidden text-right tabular-nums sm:table-cell">
                        {stats.successRate === null
                          ? '–'
                          : `${(stats.successRate * 100).toFixed(1)}%`}
                      </TableCell>
                      <TableCell className="hidden text-[13px] text-muted-foreground sm:table-cell">
                        <span className="block whitespace-nowrap">
                          <Ago iso={flow.updatedAt} now={now} timeZone={timeZone} />
                        </span>
                        {flow.publishedByName ? (
                          <span className="block max-w-[140px] truncate text-xs">
                            {flow.publishedByName}
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="w-10 text-right" onClick={(e) => e.stopPropagation()}>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="size-8"
                              aria-label={`Actions for ${flow.name}`}
                            >
                              <Ellipsis aria-hidden="true" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onSelect={() => open(flow.id)}>
                              <Workflow aria-hidden="true" />
                              Open in builder
                            </DropdownMenuItem>
                            <DropdownMenuItem asChild>
                              <Link href={`${base}/runs?flow=${encodeURIComponent(flow.id)}`}>
                                <Play aria-hidden="true" />
                                View runs
                              </Link>
                            </DropdownMenuItem>
                            {canWrite ? (
                              <>
                                <DropdownMenuItem onSelect={() => void duplicate(flow)}>
                                  <Copy aria-hidden="true" />
                                  Duplicate
                                </DropdownMenuItem>
                                {flow.status === 'draft' ? null : (
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      setPausing({ flow, pause: flow.status === 'active' })
                                    }
                                  >
                                    {flow.status === 'active' ? (
                                      <Pause aria-hidden="true" />
                                    ) : (
                                      <Play aria-hidden="true" />
                                    )}
                                    {flow.status === 'active' ? 'Pause flow' : 'Resume flow'}
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() => setDeleting(flow)}
                                >
                                  <Trash2 aria-hidden="true" />
                                  Delete
                                </DropdownMenuItem>
                              </>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </TabsContent>
      </Tabs>

      {canWrite ? (
        <>
          <NewFlowDialog
            params={params}
            open={creating}
            onOpenChange={setCreating}
            contracts={contracts}
            firstAgentId={firstAgentId}
            triggerOptions={triggerOptions}
            workspaceName={workspaceName}
            timeZone={timeZone}
            flowHref={(id) => `${base}/flows/${encodeURIComponent(id)}`}
            developersHref={`${base}/developers/webhooks`}
            contractsHref={`${base}/contracts`}
            onCreated={open}
            initialContractId={presetContractId}
          />
          <PauseFlowDialog
            params={params}
            flow={pausing?.flow ?? null}
            pause={pausing?.pause ?? true}
            onOpenChange={(o) => !o && setPausing(null)}
            onDone={() => void refetch()}
          />
          <DeleteFlowDialog
            params={params}
            flow={deleting}
            onOpenChange={(o) => !o && setDeleting(null)}
            onDeleted={() => void refetch()}
          />
        </>
      ) : null}
    </>
  );
}
