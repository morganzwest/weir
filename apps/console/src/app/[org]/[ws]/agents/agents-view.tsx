'use client';

// The Agents page (T3.5, prototype agents-pages §1, D-120): a card per agent (the whole card links
// to it) with provider and model, status, purpose, what it listens to and may call, today's turns
// and flow steps, and spend against the daily budget; the empty state; and "New agent". Live:
// agent, contract, flow and provider entries on the ledger refetch the cards. D-256, D-307:
// decision agents (no model; today the Jev engine) have their own tab, empty state and "New
// decision agent", mirrored in `?tab=decision`, shown only while an engine is set up in Settings >
// Model providers. D-262: each card's menu duplicates the agent or decision agent (paused copy)
// for people who may write.

import { useQuery } from '@tanstack/react-query';
import type { AgentListRow, JevListRow } from '@weir/core';
import { type DecisionEngineId, PROVIDER_LABELS } from '@weir/schemas';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  EmptyState,
  PageHeader,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  toast,
} from '@weir/ui';
import { AudioLines, Bot, Plus, ScrollText, Zap } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import {
  type AgentsActionResult,
  agentFormOptionsAction,
  agentRowsAction,
  jevFormOptionsAction,
  jevRowsAction,
} from '../../../../actions/agents';
import type { AgentsTab } from '../../../../lib/agents/decision-agents';
import { plural } from '../../../../lib/events/format';
import { PALETTE_INTENTS } from '../../../../lib/palette';
import { usePaletteIntent } from '../../../../lib/use-palette-intent';
import type { TenantParams } from '../../../../server/tenant-context';
import { useReturnFocus } from '../events/use-return-focus';
import { AgentAvatar } from './_components/agent-avatar';
import { CardMenu } from './_components/card-menu';
import { DuplicateAgentDialog } from './_components/duplicate-agent-dialog';
import { NewAgentForm } from './_components/new-agent-dialog';
import { NewDecisionAgentForm } from './_components/new-jev-dialog';
import { SpendBar, spendAmount } from './_components/spend-bar';
import { useAgentLive } from './_components/use-agent-live';
import { JevList } from './jev-list';

function unwrap<T>(result: AgentsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export function AgentsView({
  params,
  base,
  workspaceId,
  canWrite,
  initialRows,
  engines,
  initialJev,
  initialTab,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  canWrite: boolean;
  initialRows: AgentListRow[];
  /** D-307: the decision engines set up; none means no Decision agents tab. */
  engines: DecisionEngineId[];
  initialJev: JevListRow[];
  initialTab: AgentsTab;
}) {
  const hasDecision = engines.length > 0;
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const restoreFocus = useReturnFocus(creating);
  const [tab, setTab] = useState<AgentsTab>(initialTab);
  const [creatingJev, setCreatingJev] = useState(false);
  const restoreJevFocus = useReturnFocus(creatingJev);
  // The agent or decision agent being duplicated; kept while the dialog closes so it does not flash.
  const [duplicateId, setDuplicateId] = useState<string | null>(null);
  const [duplicating, setDuplicating] = useState(false);
  const duplicate = useCallback((agentId: string) => {
    setDuplicateId(agentId);
    setDuplicating(true);
  }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (tab === 'agents') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    const next = `${url.pathname}${url.search}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [tab]);
  // "Create an agent" from the command palette (T6.5).
  usePaletteIntent(PALETTE_INTENTS.create, () => {
    if (canWrite) setCreating(true);
  });
  const rows = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'rows'],
    queryFn: async () => unwrap(await agentRowsAction(params)),
    initialData: initialRows,
  });
  const options = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'form-options'],
    queryFn: async () => unwrap(await agentFormOptionsAction(params)),
    enabled: creating,
    staleTime: 0,
  });
  const jevRows = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'jev-rows'],
    queryFn: async () => unwrap(await jevRowsAction(params)),
    initialData: initialJev,
    enabled: engines.includes('jev'),
  });
  const jevOptions = useQuery({
    queryKey: ['ws', workspaceId, 'agents', 'jev-form-options'],
    queryFn: async () => unwrap(await jevFormOptionsAction(params)),
    enabled: creatingJev,
    staleTime: 0,
  });
  const refetchAgents = rows.refetch;
  const refetchJev = jevRows.refetch;
  const refetch = useCallback(() => {
    void refetchAgents();
    if (hasDecision) void refetchJev();
  }, [refetchAgents, refetchJev, hasDecision]);
  useAgentLive(refetch);

  const newAgent = (label: string) => (
    <Button onClick={() => setCreating(true)}>
      <Plus aria-hidden="true" />
      {label}
    </Button>
  );

  const newDecisionAgent = (
    <Button onClick={() => setCreatingJev(true)}>
      <Plus aria-hidden="true" />
      New decision agent
    </Button>
  );

  const agentCards =
    rows.data.length === 0 ? (
      <EmptyState
        icon={Bot}
        headingLevel={2}
        title="No agents yet"
        description="An agent has a purpose, a model from any connected provider, knowledge it can read and contracts it may call."
        action={canWrite ? newAgent('Create an agent') : undefined}
      />
    ) : (
      <ul
        aria-label="Agents"
        className="grid grid-cols-1 gap-4 sm:grid-cols-[repeat(2,minmax(0,1fr))] xl:grid-cols-[repeat(3,minmax(0,1fr))]"
      >
        {rows.data.map((agent) => (
          <li key={agent.id} className="min-w-0">
            <AgentCard
              agent={agent}
              href={`${base}/agents/${encodeURIComponent(agent.id)}`}
              onDuplicate={canWrite ? () => duplicate(agent.id) : undefined}
            />
          </li>
        ))}
      </ul>
    );

  return (
    <>
      <PageHeader
        title="Agents"
        description="Vendor-agnostic agents that read knowledge, answer people, and trigger processes only through the contracts they are granted."
        actions={
          <>
            {/* D-230: the workspace's shared voices; every member may read them. */}
            <Button variant="outline" asChild>
              <Link href={`${base}/agents/voices`}>
                <AudioLines aria-hidden="true" />
                Voices
              </Link>
            </Button>
            {canWrite
              ? hasDecision && tab === 'decision'
                ? newDecisionAgent
                : newAgent('New agent')
              : null}
          </>
        }
      />
      {hasDecision ? (
        <Tabs value={tab} onValueChange={(value) => setTab(value as AgentsTab)} className="gap-4">
          <TabsList variant="underline" aria-label="Kind of agent">
            <TabsTrigger value="agents">Agents</TabsTrigger>
            <TabsTrigger value="decision">Decision agents</TabsTrigger>
          </TabsList>
          <TabsContent value="decision">
            <JevList
              rows={jevRows.data}
              base={base}
              canWrite={canWrite}
              onNew={() => setCreatingJev(true)}
              onDuplicate={canWrite ? duplicate : undefined}
            />
          </TabsContent>
          <TabsContent value="agents">{agentCards}</TabsContent>
        </Tabs>
      ) : (
        agentCards
      )}
      {canWrite ? (
        <DuplicateAgentDialog
          open={duplicating}
          onOpenChange={setDuplicating}
          params={params}
          workspaceId={workspaceId}
          agentId={duplicateId}
          onDuplicated={(copy) => {
            toast.success(copy.kind === 'jev' ? 'Decision agent duplicated' : 'Agent duplicated', {
              description: `${copy.name} is paused. Activate it when it is ready.`,
            });
            refetch();
            router.push(`${base}/agents/${encodeURIComponent(copy.id)}`);
          }}
        />
      ) : null}
      {canWrite && hasDecision ? (
        <Dialog open={creatingJev} onOpenChange={setCreatingJev}>
          <DialogContent onCloseAutoFocus={restoreJevFocus} size="wide">
            {creatingJev ? (
              <NewDecisionAgentForm
                params={params}
                engines={engines}
                options={jevOptions.data}
                onDone={(jev) => {
                  setCreatingJev(false);
                  toast.success('Decision agent created', {
                    description: 'Try its rules in the playground or send it an event.',
                  });
                  void refetchJev();
                  router.push(`${base}/agents/${encodeURIComponent(jev.id)}`);
                }}
              />
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}
      {canWrite ? (
        <Dialog open={creating} onOpenChange={setCreating}>
          <DialogContent onCloseAutoFocus={restoreFocus} size="wide">
            {creating ? (
              <NewAgentForm
                params={params}
                base={base}
                options={options.data}
                onDone={(agent) => {
                  setCreating(false);
                  toast.success('Agent created', {
                    description: 'Add knowledge and test it in the playground.',
                  });
                  void refetchAgents();
                  router.push(`${base}/agents/${encodeURIComponent(agent.id)}`);
                }}
              />
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}

/** Most trigger and contract chips an agent card shows before collapsing the rest into "+N more". */
const MAX_CHIPS = 5;

function AgentCard({
  agent,
  href,
  onDuplicate,
}: {
  agent: AgentListRow;
  href: string;
  onDuplicate?: (() => void) | undefined;
}) {
  const { usage } = agent;
  // Show at most MAX_CHIPS triggers and contracts (triggers first), then a "+N more" chip.
  const shownSubscribes = agent.subscribes.slice(0, MAX_CHIPS);
  const shownContracts = agent.contracts.slice(0, MAX_CHIPS - shownSubscribes.length);
  const hiddenNames = [
    ...agent.subscribes.slice(shownSubscribes.length),
    ...agent.contracts.slice(shownContracts.length).map((contract) => contract.name),
  ];
  const hiddenChips = hiddenNames.length;
  return (
    <article
      data-agent-id={agent.id}
      className="relative flex h-full flex-col rounded-[10px] border bg-card text-card-foreground shadow-xs transition-colors focus-within:ring-2 focus-within:ring-ring hover:border-foreground/20"
    >
      <div className="flex items-start gap-3 px-4 pt-4">
        <AgentAvatar />
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-semibold text-[14.5px]">
            {/* The whole card is the link (stretched), so keyboard users get one stop per card. */}
            <Link
              href={href}
              className="outline-none after:absolute after:inset-0 after:rounded-[10px] after:content-['']"
            >
              {agent.name}
            </Link>
          </h2>
          <p className="truncate text-muted-foreground text-xs">
            {PROVIDER_LABELS[agent.provider]} · <code className="font-mono">{agent.model}</code>
          </p>
        </div>
        <StatusBadge status={agent.status} />
        {onDuplicate ? <CardMenu name={agent.name} onDuplicate={onDuplicate} /> : null}
      </div>
      <div className="flex flex-1 flex-col gap-2.5 px-4 pt-3 pb-3">
        <p className="line-clamp-3 min-h-[42px] text-[13px] text-muted-foreground">
          {agent.purpose}
        </p>
        {agent.subscribes.length + agent.contracts.length > 0 ? (
          <ul aria-label="Listens to and may call" className="flex flex-wrap gap-1">
            {shownSubscribes.map((name) => (
              <li key={`e:${name}`}>
                <Badge variant="outline" className="max-w-[220px] font-mono font-normal">
                  <Zap aria-hidden="true" />
                  <span className="sr-only">Listens to </span>
                  <span className="truncate" title={name}>
                    {name}
                  </span>
                </Badge>
              </li>
            ))}
            {shownContracts.map((contract) => (
              <li key={`c:${contract.id}`}>
                <Badge variant="agent" className="max-w-[220px] font-mono font-normal">
                  <ScrollText aria-hidden="true" />
                  <span className="sr-only">May call </span>
                  <span className="truncate" title={contract.name}>
                    {contract.name}
                  </span>
                </Badge>
              </li>
            ))}
            {hiddenChips > 0 ? (
              <li>
                <Badge
                  variant="outline"
                  className="font-normal text-muted-foreground"
                  title={hiddenNames.join(', ')}
                >
                  +{hiddenChips} more
                </Badge>
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-t px-4 py-2.5 text-muted-foreground text-xs">
        <span>
          {plural(usage.turnsToday, 'turn')} · {plural(usage.stepsToday, 'flow step')} today
        </span>
        <span className="ml-auto flex items-center gap-2">
          <SpendBar
            className="w-[90px] sm:w-[130px]"
            label={`Spend today for ${agent.name}`}
            spentMicroPence={usage.spendTodayMicroPence}
            budgetPence={agent.dailyBudgetPence}
          />
          <span className="tabular-nums text-foreground">
            {spendAmount(usage.spendTodayMicroPence)}
          </span>
        </span>
      </div>
    </article>
  );
}
