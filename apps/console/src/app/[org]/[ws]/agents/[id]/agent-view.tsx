'use client';

// The Agent page (T3.5, prototype agents-pages §2, SPEC FR-40, FR-42, FR-47, D-12, D-25, D-120):
// header with status, provider, model and spend today; Pause or Activate (confirmed); the overflow
// menu (View on ledger, Duplicate (D-262), Delete agent with the typed name and the flows that use
// it); the paused alert; then the Configuration, Access and knowledge, Tests, Activity and History
// (D-261) tabs, mirrored in `?tab=`. The header says how many tests are failing (D-290).
// Live: agent, contract, flow, provider and run entries on the ledger refetch the page; the tests
// are polled while a run is queued or running.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentActivity, AgentPage, AgentTests, SentEvent } from '@weir/core';
import {
  AGENT_COPY,
  AGENT_DRAFT_COPY,
  type AgentDetail,
  agentTestFailingLabel,
  formatPence,
  PROVIDER_LABELS,
  SHADOW_BATCH_COPY,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Label,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from '@weir/ui';
import {
  BookLock,
  CircleX,
  Copy,
  Ellipsis,
  FilePen,
  Ghost,
  Layers,
  Loader2,
  Pause,
  Play,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from 'react';
import { agentTestsAction } from '../../../../../actions/agent-tests';
import {
  type AgentsActionResult,
  activateAgentAction,
  agentActivityAction,
  agentHistoryAction,
  agentPageAction,
  deleteAgentAction,
  pauseAgentAction,
} from '../../../../../actions/agents';
import { useConversationLink } from '../../../../../components/conversation/use-conversation-link';
import { StartShadowDialog } from '../../../../../components/shadow/start-shadow';
import { StartShadowBatchDialog } from '../../../../../components/shadow/start-shadow-batch';
import { runsTriggered } from '../../../../../lib/events/format';
import type { TenantParams } from '../../../../../server/tenant-context';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { FieldError } from '../../contracts/_components/field-error';
import { EventSheet, type SheetTab } from '../../events/event-sheet';
import { useReturnFocus } from '../../events/use-return-focus';
import { AgentAvatar } from '../_components/agent-avatar';
import { DuplicateAgentDialog } from '../_components/duplicate-agent-dialog';
import { spendAmount } from '../_components/spend-bar';
import { useAgentLive } from '../_components/use-agent-live';
import { AccessTab } from './access-tab';
import { ActivityTab } from './activity-tab';
import { ConfigTab } from './config-tab';
import { ConnectorGrants, connectorToolsKey } from './connector-grants';
import { ConversationsCard } from './conversations-card';
import { HistoryTab, historyKey } from './history-tab';
import { PlaygroundTab } from './playground-tab';
import {
  AGENT_TAB_LABELS,
  type AgentTab,
  defaultAgentTab,
  hasPlayground,
  visibleAgentTabs,
} from './tabs';
import { TestsTab } from './tests-tab';

/** How often the tests refetch while a run is queued or running. */
const TESTS_POLL_MS = 3_000;

function unwrap<T>(result: AgentsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export interface AgentViewProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  can: { write: boolean; readRuns: boolean; sendEvents: boolean; readEvents: boolean };
  initialPage: AgentPage;
  initialActivity: AgentActivity | null;
  initialTests: AgentTests | null;
  initialTab: AgentTab;
}

export function AgentView(props: AgentViewProps) {
  const { params, base, workspaceId, timeZone, can } = props;
  const agentId = props.initialPage.agent.id;
  const router = useRouter();
  const conversationLink = useConversationLink();
  const queryClient = useQueryClient();
  const pageKey = useMemo(
    () => ['ws', workspaceId, 'agents', 'page', agentId] as const,
    [workspaceId, agentId],
  );

  const [gone, setGone] = useState(false);
  const page = useQuery({
    queryKey: pageKey,
    queryFn: async () => {
      const result = await agentPageAction(params, agentId);
      // Deleted elsewhere: keep the last copy and say so, rather than throwing.
      if (!result.ok && result.code === 'not_found') {
        setGone(true);
        return queryClient.getQueryData<AgentPage>(pageKey) ?? props.initialPage;
      }
      return unwrap(result);
    },
    initialData: props.initialPage,
  });
  const activity = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'activity', agentId],
    queryFn: async () => unwrap(await agentActivityAction(params, agentId)),
    initialData: props.initialActivity ?? undefined,
    enabled: can.readRuns,
  });
  const tests = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'tests', agentId],
    queryFn: async () => unwrap(await agentTestsAction(params, agentId)),
    initialData: props.initialTests ?? undefined,
    refetchInterval: (query) => (query.state.data?.active ? TESTS_POLL_MS : false),
  });
  const refetchPage = page.refetch;
  const refetchActivity = activity.refetch;
  const refetchTests = tests.refetch;
  const refresh = useCallback(() => {
    void refetchPage();
    if (can.readRuns) void refetchActivity();
    void refetchTests();
    void queryClient.invalidateQueries({ queryKey: connectorToolsKey(workspaceId) });
    void queryClient.invalidateQueries({ queryKey: historyKey(workspaceId, agentId) });
  }, [refetchPage, refetchActivity, refetchTests, can.readRuns, queryClient, workspaceId, agentId]);
  useAgentLive(refresh);

  const data = page.data;
  const { agent, usage } = data;
  const active = agent.status === 'active';

  const playground = hasPlayground(agent.subscribes);
  const tabs = visibleAgentTabs(playground);
  const [chosenTab, setTab] = useState<AgentTab>(props.initialTab);
  // A tab that is no longer shown (the subscription was removed) falls back to the default.
  const tab = tabs.includes(chosenTab) ? chosenTab : defaultAgentTab(playground);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (tab === defaultAgentTab(playground)) url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    const next = `${url.pathname}${url.search}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [tab, playground]);

  // The event sheet for Activity rows: the event that triggered the turn.
  const [sheetId, setSheetId] = useState<string | null>(null);
  const [sheetTab, setSheetTab] = useState<SheetTab>('overview');
  const openEvent = useCallback((id: string) => {
    setSheetTab('overview');
    setSheetId(id);
  }, []);
  const closeSheet = useCallback(() => setSheetId(null), []);
  const restoreSheetFocus = useReturnFocus(sheetId !== null);
  const afterReplay = (sent: SentEvent) => {
    closeSheet();
    const open = {
      label: sent.accepted ? 'View' : 'Details',
      onClick: () => openEvent(sent.event.id),
    };
    if (sent.accepted) {
      toast.success('Event accepted', {
        description: runsTriggered(sent.event.id, sent.runCount),
        action: open,
        duration: 7000,
      });
    } else {
      toast.error('Gateway blocked the event', {
        description: sent.event.reason ?? undefined,
        action: open,
        duration: 7000,
      });
    }
    refresh();
  };

  // D-261: fetched once History is opened; a save (new updatedAt) fetches it again.
  const history = useQuery({
    queryKey: [...historyKey(workspaceId, agentId), agent.updatedAt],
    queryFn: async () => unwrap(await agentHistoryAction(params, agentId)),
    enabled: tab === 'history',
  });

  const [confirmStatus, setConfirmStatus] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  // D-320: "Shadow a ticket".
  const [shadowing, setShadowing] = useState(false);
  // D-323: "Shadow many tickets".
  const [batching, setBatching] = useState(false);
  const [busy, setBusy] = useState(false);

  /** A save on a tab or in the header: the page shows the stored agent at once. */
  const saved = useCallback(
    (next: AgentDetail) => {
      queryClient.setQueryData<AgentPage>(pageKey, (old) => (old ? { ...old, agent: next } : old));
      void refetchPage();
    },
    [queryClient, refetchPage, pageKey],
  );

  async function changeStatus() {
    setBusy(true);
    const result = active
      ? await pauseAgentAction(params, agent.id)
      : await activateAgentAction(params, agent.id);
    setBusy(false);
    setConfirmStatus(false);
    if (result.ok) {
      saved(result.value);
      toast.success(active ? 'Agent paused' : 'Agent active', { description: agent.name });
    } else {
      toast.error(active ? 'Could not pause the agent' : 'Could not activate the agent', {
        description: result.error,
      });
      void refetchPage();
    }
  }

  const ledgerHref = `${base}/ledger?${new URLSearchParams({ q: agent.name })}`;

  return (
    <>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <AgentAvatar size="lg" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="break-words font-semibold text-[22px] tracking-[-0.02em]">
                {agent.name}
              </h1>
              <StatusBadge status={agent.status} />
              {data.draft ? (
                <Badge variant="outline" className="border-warning/50 text-warning">
                  <FilePen aria-hidden="true" />
                  {AGENT_DRAFT_COPY.badge}
                </Badge>
              ) : null}
              {tests.data && tests.data.summary.failing > 0 ? (
                <Badge variant="danger" asChild>
                  <button
                    type="button"
                    className="cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    onClick={() => setTab('tests')}
                  >
                    <CircleX aria-hidden="true" />
                    {agentTestFailingLabel(tests.data.summary)}
                  </button>
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 text-[13.5px] text-muted-foreground">
              {PROVIDER_LABELS[agent.provider]} · <code className="font-mono">{agent.model}</code> ·{' '}
              {spendAmount(usage.spendTodayMicroPence)} of {formatPence(agent.dailyBudgetPence)}{' '}
              today
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {can.write && !gone && can.readEvents ? (
            <Button variant="outline" onClick={() => setShadowing(true)}>
              <Ghost aria-hidden="true" />
              Shadow a ticket
            </Button>
          ) : null}
          {can.write && !gone && can.readEvents ? (
            <Button variant="outline" onClick={() => setBatching(true)}>
              <Layers aria-hidden="true" />
              {SHADOW_BATCH_COPY.start}
            </Button>
          ) : null}
          {can.write && !gone ? (
            <Button variant="outline" onClick={() => setConfirmStatus(true)}>
              {active ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
              {active ? 'Pause' : 'Activate'}
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More agent actions">
                <Ellipsis aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => router.push(ledgerHref)}>
                <BookLock aria-hidden="true" />
                View on ledger
              </DropdownMenuItem>
              {can.write && !gone ? (
                <>
                  <DropdownMenuItem onSelect={() => setDuplicating(true)}>
                    <Copy aria-hidden="true" />
                    Duplicate
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                    <Trash2 aria-hidden="true" />
                    Delete agent
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {gone ? (
        <Alert variant="danger" className="mb-4">
          <TriangleAlert aria-hidden="true" />
          <AlertTitle>Deleted</AlertTitle>
          <AlertDescription>
            Someone deleted this agent. Changes can no longer be saved.
          </AlertDescription>
        </Alert>
      ) : active ? null : (
        <Alert variant="warning" className="mb-4">
          <Pause aria-hidden="true" />
          <AlertTitle>Paused</AlertTitle>
          <AlertDescription>{AGENT_COPY.pausedAlert}</AlertDescription>
        </Alert>
      )}

      <Tabs value={tab} onValueChange={(value) => setTab(value as AgentTab)} className="gap-4">
        {/* Underline tabs for page sections (agents-pages.md §2), as on Settings and Ledger. */}
        <TabsList variant="underline" aria-label="Agent">
          {tabs.map((key) => (
            <TabsTrigger key={key} value={key}>
              {AGENT_TAB_LABELS[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        {playground ? (
          <TabsContent value="playground">
            <PlaygroundTab
              params={params}
              base={base}
              workspaceId={workspaceId}
              timeZone={timeZone}
              agent={{ id: agent.id, name: agent.name, status: agent.status }}
              canSend={can.sendEvents && !gone}
              draft={data.draft}
            />
          </TabsContent>
        ) : null}
        <TabsContent value="config">
          <ConfigTab
            params={params}
            base={base}
            page={data}
            canWrite={can.write && !gone}
            onSaved={saved}
            onStale={() => void refetchPage()}
            onDraftChanged={() => void refetchPage()}
          />
        </TabsContent>
        <TabsContent value="access">
          <AccessTab
            params={params}
            base={base}
            page={data}
            canWrite={can.write && !gone}
            onSaved={saved}
            onStale={() => void refetchPage()}
            connectorTools={
              <>
                {/* T7.10: grant a connection's read-only MCP tools in one go (applies at once). */}
                <ConnectorGrants
                  params={params}
                  workspaceId={workspaceId}
                  agentId={agent.id}
                  grantedContractIds={data.agent.contracts.map((c) => c.id)}
                  canWrite={can.write && !gone}
                  onGranted={() => void refetchPage()}
                />
                {/* D-355: the inboxes it answers and taking turns (applies at once). */}
                <ConversationsCard
                  params={params}
                  workspaceId={workspaceId}
                  agentId={agent.id}
                  agentUpdatedAt={data.agent.updatedAt}
                  canWrite={can.write && !gone}
                  onSaved={() => void refetchPage()}
                />
              </>
            }
          />
        </TabsContent>
        <TabsContent value="tests">
          <TestsTab
            params={params}
            workspaceId={workspaceId}
            agent={{ id: agent.id, name: agent.name }}
            tests={tests.data}
            contracts={data.agent.contracts.map((c) => c.name)}
            timeZone={timeZone}
            canWrite={can.write && !gone}
            onChanged={() => void refetchTests()}
          />
        </TabsContent>
        <TabsContent value="activity">
          <ActivityTab
            base={base}
            activity={can.readRuns ? (activity.data ?? null) : null}
            timeZone={timeZone}
            onOpenEvent={can.readEvents ? openEvent : undefined}
            conversationHrefFor={can.readEvents && can.readRuns ? conversationLink : undefined}
          />
        </TabsContent>
        <TabsContent value="history">
          <HistoryTab
            params={params}
            workspaceId={workspaceId}
            agent={{ id: agent.id, name: agent.name, updatedAt: agent.updatedAt }}
            history={history.data}
            timeZone={timeZone}
            canWrite={can.write && !gone}
            onRestored={refresh}
          />
        </TabsContent>
      </Tabs>
      {can.readEvents ? (
        <EventSheet
          params={params}
          workspaceId={workspaceId}
          base={base}
          eventId={sheetId}
          timeZone={timeZone}
          canReplay={can.sendEvents && !gone}
          tab={sheetTab}
          onTabChange={setSheetTab}
          onClose={closeSheet}
          onCloseAutoFocus={restoreSheetFocus}
          onOpenEvent={openEvent}
          onReplayed={afterReplay}
        />
      ) : null}

      {can.write ? (
        <ConfirmDialog
          open={confirmStatus}
          onOpenChange={setConfirmStatus}
          busy={busy}
          title={active ? `Pause ${agent.name}?` : `Activate ${agent.name}?`}
          description={active ? AGENT_COPY.pauseBody : AGENT_COPY.activateBody}
          confirm={active ? 'Pause agent' : 'Activate'}
          destructive={active}
          onConfirm={() => void changeStatus()}
        />
      ) : null}
      {can.write && can.readEvents ? (
        <StartShadowDialog
          open={shadowing}
          onOpenChange={setShadowing}
          params={params}
          agentId={agent.id}
          agentName={agent.name}
          draftNext={data.draft?.nextVersion ?? null}
        />
      ) : null}
      {can.write && can.readEvents ? (
        <StartShadowBatchDialog
          open={batching}
          onOpenChange={setBatching}
          params={params}
          base={base}
          agentId={agent.id}
          agentName={agent.name}
          draftNext={data.draft?.nextVersion ?? null}
        />
      ) : null}
      {can.write ? (
        <DuplicateAgentDialog
          open={duplicating}
          onOpenChange={setDuplicating}
          params={params}
          workspaceId={workspaceId}
          agentId={agent.id}
          onDuplicated={(copy) => {
            toast.success('Agent duplicated', {
              description: `${copy.name} is paused. Activate it when it is ready.`,
            });
            router.push(`${base}/agents/${encodeURIComponent(copy.id)}`);
          }}
        />
      ) : null}
      {can.write ? (
        <DeleteAgentDialog
          open={deleting}
          onOpenChange={setDeleting}
          params={params}
          page={data}
          onDeleted={() => {
            toast.success('Agent deleted', { description: agent.name });
            router.push(`${base}/agents`);
          }}
        />
      ) : null}
    </>
  );
}

/** Delete with the typed name; a Jev uses it too (D-256). */
export function DeleteAgentDialog({
  open,
  onOpenChange,
  params,
  page,
  onDeleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  params: TenantParams;
  page: Pick<AgentPage, 'flows'> & { agent: { id: string; name: string } };
  onDeleted: () => void;
}) {
  const restoreFocus = useReturnFocus(open);
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const { agent, flows } = page;
  const matches = typed.trim() === agent.name;

  useEffect(() => {
    if (!open) {
      setTyped('');
      setError(undefined);
    }
  }, [open]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!matches) {
      setError(AGENT_COPY.confirmName(agent.name));
      return;
    }
    setBusy(true);
    const result = await deleteAgentAction(params, agent.id, { confirmName: typed.trim() });
    setBusy(false);
    if (result.ok) {
      onOpenChange(false);
      onDeleted();
    } else {
      setError(result.error);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent onCloseAutoFocus={restoreFocus}>
        <form onSubmit={submit} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Delete {agent.name}?</DialogTitle>
            <DialogDescription>
              {flows.length > 0 ? (
                <>
                  <strong className="text-foreground">
                    Used in {flows.length} {flows.length === 1 ? 'flow' : 'flows'}:
                  </strong>{' '}
                  {flows.map((f) => f.name).join(', ')}. Those steps will fail validation until you
                  choose another agent.
                </>
              ) : (
                AGENT_COPY.deleteUnused
              )}{' '}
              Its contract grants, knowledge and subscriptions are removed.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={inputId}>
              Type <span className="font-mono">{agent.name}</span> to confirm
            </Label>
            <Input
              id={inputId}
              autoComplete="off"
              value={typed}
              onChange={(e) => {
                setTyped(e.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : hintId}
            />
            <span id={hintId} className="sr-only">
              {AGENT_COPY.confirmName(agent.name)}
            </span>
            <FieldError id={errorId} message={error} />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={busy}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="destructive" disabled={busy || !matches}>
              {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
              Delete agent
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
