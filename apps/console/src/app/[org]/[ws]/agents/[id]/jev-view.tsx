'use client';

// A decision agent's page (D-256, D-307; the Jev engine): header with status, its engine, rule
// count and turns today; Pause or Activate (confirmed); the overflow menu (View on ledger,
// Duplicate (D-262), Delete with the typed name); the paused alert, or while Jev is turned off in
// Model providers the engine alert (Activate and Duplicate are then unavailable), or while Jev
// needs an API key (D-309) the key alert (turns that would ask Jev are skipped until one is added);
// then the Rules, Access, Subscriptions, Activity, History (D-261) and (for guest messages)
// Playground tabs, mirrored in `?tab=`. Rules saves name, purpose and rules with the copy the edit
// started from; Access and Subscriptions save the grants and events as one set. Live: ledger
// entries refetch the page.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentActivity, JevPage } from '@weir/core';
import {
  DECISION_ENGINE_COPY,
  DECISION_ENGINE_LABELS,
  JEV_COPY,
  type JevDetail,
  jevRuleContracts,
  jevRuleEvents,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  Label,
  RiskBadge,
  StatusBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  toast,
} from '@weir/ui';
import {
  BookLock,
  Copy,
  Ellipsis,
  KeyRound,
  ListChecks,
  Loader2,
  Pause,
  Play,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  type AgentsActionResult,
  agentActivityAction,
  agentHistoryAction,
  jevPageAction,
  setJevAccessAction,
  setJevStatusAction,
  updateJevAction,
} from '../../../../../actions/agents';
import {
  checkRulesDraft,
  fromRulesDraft,
  type RulesDraft,
  rulesErrorsOf,
  toRulesDraft,
} from '../../../../../lib/agents/jev-form';
import { plural } from '../../../../../lib/events/format';
import type { TenantParams } from '../../../../../server/tenant-context';
import { CardHead } from '../../contracts/_components/card-head';
import { ConfirmDialog } from '../../contracts/_components/confirm-dialog';
import { FieldError } from '../../contracts/_components/field-error';
import { ChangeNote, noteOf } from '../_components/change-note';
import { DuplicateAgentDialog } from '../_components/duplicate-agent-dialog';
import { JevEventList } from '../_components/jev-event-list';
import { JevRulesEditor } from '../_components/jev-rules-editor';
import { useAgentLive } from '../_components/use-agent-live';
import { ActivityTab } from './activity-tab';
import { DeleteAgentDialog } from './agent-view';
import { ConversationsCard } from './conversations-card';
import { HistoryTab, historyKey } from './history-tab';
import { PlaygroundTab } from './playground-tab';
import { hasPlayground, JEV_TAB_LABELS, type JevTab, jevTab, visibleJevTabs } from './tabs';

function unwrap<T>(result: AgentsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export interface JevViewProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  can: { write: boolean; readRuns: boolean; sendEvents: boolean; readEvents: boolean };
  initialPage: JevPage;
  initialActivity: AgentActivity | null;
  initialTab: JevTab;
  /** D-307: the Jev engine is set up; while it is off the agent cannot be activated. */
  engineOn: boolean;
  /** D-309: Jev was set up before keys were needed and has no API key yet. */
  engineNeedsKey?: boolean;
}

export function JevView(props: JevViewProps) {
  const { params, base, workspaceId, timeZone, can, engineOn, engineNeedsKey = false } = props;
  const agentId = props.initialPage.jev.id;
  const router = useRouter();
  const queryClient = useQueryClient();
  const pageKey = useMemo(
    () => ['ws', workspaceId, 'agents', 'jev-page', agentId] as const,
    [workspaceId, agentId],
  );
  const [gone, setGone] = useState(false);
  const page = useQuery({
    queryKey: pageKey,
    queryFn: async () => {
      const result = await jevPageAction(params, agentId);
      if (!result.ok && result.code === 'not_found') {
        setGone(true);
        return queryClient.getQueryData<JevPage>(pageKey) ?? props.initialPage;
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
  const refetchPage = page.refetch;
  const refetchActivity = activity.refetch;
  const refresh = useCallback(() => {
    void refetchPage();
    if (can.readRuns) void refetchActivity();
    void queryClient.invalidateQueries({ queryKey: historyKey(workspaceId, agentId) });
  }, [refetchPage, refetchActivity, can.readRuns, queryClient, workspaceId, agentId]);
  useAgentLive(refresh);

  const data = page.data;
  const { jev, usage } = data;
  const active = jev.status === 'active';
  const writable = can.write && !gone;

  const playground = hasPlayground(jev.subscribes);
  const tabs = visibleJevTabs(playground);
  const [chosenTab, setTab] = useState<JevTab>(props.initialTab);
  const tab = tabs.includes(chosenTab) ? chosenTab : jevTab(undefined, playground);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (tab === 'rules') url.searchParams.delete('tab');
    else url.searchParams.set('tab', tab);
    const next = `${url.pathname}${url.search}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [tab]);

  const saved = useCallback(
    (next: JevDetail) => {
      queryClient.setQueryData<JevPage>(pageKey, (old) => (old ? { ...old, jev: next } : old));
      void refetchPage();
    },
    [queryClient, refetchPage, pageKey],
  );

  // D-261: fetched once History is opened; a save (new updatedAt) fetches it again.
  const history = useQuery({
    queryKey: [...historyKey(workspaceId, agentId), jev.updatedAt],
    queryFn: async () => unwrap(await agentHistoryAction(params, agentId)),
    enabled: tab === 'history',
  });

  const engineAlertId = useId();
  const [confirmStatus, setConfirmStatus] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [busy, setBusy] = useState(false);

  async function changeStatus() {
    setBusy(true);
    const result = await setJevStatusAction(params, jev.id, active ? 'paused' : 'active');
    setBusy(false);
    setConfirmStatus(false);
    if (result.ok) {
      saved(result.value);
      toast.success(active ? 'Decision agent paused' : 'Decision agent active', {
        description: jev.name,
      });
    } else {
      toast.error(
        active ? 'Could not pause the decision agent' : 'Could not activate the decision agent',
        {
          description: result.error,
        },
      );
      void refetchPage();
    }
  }

  const ledgerHref = `${base}/ledger?${new URLSearchParams({ q: jev.name })}`;
  const rules = jev.rules.rules.length;

  return (
    <>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className="flex size-11 flex-none items-center justify-center rounded-[12px] bg-agent-bg text-agent"
          >
            <ListChecks className="size-5" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="break-words font-semibold text-[22px] tracking-[-0.02em]">
                {jev.name}
              </h1>
              <StatusBadge status={jev.status} />
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[13.5px] text-muted-foreground">
              <Badge variant="outline" className="font-normal">
                <span className="sr-only">Engine: </span>
                {DECISION_ENGINE_LABELS.jev}
              </Badge>
              <span>
                Decision agent · {plural(rules, 'rule')} · {plural(usage.turnsToday, 'turn')} today
              </span>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {writable ? (
            <Button
              variant="outline"
              onClick={() => setConfirmStatus(true)}
              // D-307: a decision agent activates only while its engine is set up.
              disabled={!active && !engineOn}
              aria-describedby={!active && !engineOn ? engineAlertId : undefined}
            >
              {active ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
              {active ? 'Pause' : 'Activate'}
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More decision agent actions">
                <Ellipsis aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => router.push(ledgerHref)}>
                <BookLock aria-hidden="true" />
                View on ledger
              </DropdownMenuItem>
              {writable ? (
                <>
                  <DropdownMenuItem disabled={!engineOn} onSelect={() => setDuplicating(true)}>
                    <Copy aria-hidden="true" />
                    Duplicate
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(true)}>
                    <Trash2 aria-hidden="true" />
                    Delete decision agent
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
            Someone deleted this decision agent. Changes can no longer be saved.
          </AlertDescription>
        </Alert>
      ) : !engineOn ? (
        <Alert variant="warning" className="mb-4" id={engineAlertId}>
          <Pause aria-hidden="true" />
          <AlertTitle>{DECISION_ENGINE_LABELS.jev} is turned off</AlertTitle>
          <AlertDescription>
            <p>
              {DECISION_ENGINE_COPY.turnedOffBanner(DECISION_ENGINE_LABELS.jev)}{' '}
              <Link
                href={`${base}/settings/providers?view=engines`}
                className="underline underline-offset-2"
              >
                Open Decision engines
              </Link>
            </p>
          </AlertDescription>
        </Alert>
      ) : engineNeedsKey ? (
        <Alert variant="warning" className="mb-4">
          <KeyRound aria-hidden="true" />
          <AlertTitle>{DECISION_ENGINE_LABELS.jev} needs an API key</AlertTitle>
          <AlertDescription>
            <p>
              Rules that ask {DECISION_ENGINE_LABELS.jev} questions are skipped until someone adds a
              TypeSafe API key.{' '}
              <Link
                href={`${base}/settings/providers?view=engines`}
                className="underline underline-offset-2"
              >
                Open Decision engines
              </Link>
            </p>
          </AlertDescription>
        </Alert>
      ) : active ? null : (
        <Alert variant="warning" className="mb-4">
          <Pause aria-hidden="true" />
          <AlertTitle>Paused</AlertTitle>
          <AlertDescription>
            This decision agent is paused. It ignores new events until you activate it.
          </AlertDescription>
        </Alert>
      )}

      <Tabs value={tab} onValueChange={(value) => setTab(value as JevTab)} className="gap-4">
        <TabsList variant="underline" aria-label="Decision agent">
          {tabs.map((key) => (
            <TabsTrigger key={key} value={key}>
              {JEV_TAB_LABELS[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="rules">
          <RulesTab
            params={params}
            page={data}
            canWrite={writable}
            onSaved={saved}
            onStale={() => void refetchPage()}
          />
        </TabsContent>
        <TabsContent value="access">
          <AccessTab
            params={params}
            page={data}
            canWrite={writable}
            onSaved={saved}
            onStale={() => void refetchPage()}
          />
        </TabsContent>
        <TabsContent value="subscriptions">
          <div className="grid gap-4">
            <SubscriptionsTab
              params={params}
              jev={jev}
              canWrite={writable}
              onSaved={saved}
              onStale={() => void refetchPage()}
            />
            {/* D-355: the inboxes it answers and taking turns (applies at once). */}
            <ConversationsCard
              params={params}
              workspaceId={workspaceId}
              agentId={jev.id}
              agentUpdatedAt={jev.updatedAt}
              canWrite={writable}
              onSaved={() => void refetchPage()}
            />
          </div>
        </TabsContent>
        <TabsContent value="activity">
          <ActivityTab
            base={base}
            activity={can.readRuns ? (activity.data ?? null) : null}
            timeZone={timeZone}
            rulesBased
          />
        </TabsContent>
        <TabsContent value="history">
          <HistoryTab
            params={params}
            workspaceId={workspaceId}
            agent={{ id: jev.id, name: jev.name, updatedAt: jev.updatedAt }}
            history={history.data}
            timeZone={timeZone}
            canWrite={writable}
            onRestored={refresh}
          />
        </TabsContent>
        {playground ? (
          <TabsContent value="playground">
            <PlaygroundTab
              params={params}
              base={base}
              workspaceId={workspaceId}
              timeZone={timeZone}
              agent={{ id: jev.id, name: jev.name, status: jev.status }}
              canSend={can.sendEvents && !gone}
            />
          </TabsContent>
        ) : null}
      </Tabs>

      {can.write ? (
        <ConfirmDialog
          open={confirmStatus}
          onOpenChange={setConfirmStatus}
          busy={busy}
          title={active ? `Pause ${jev.name}?` : `Activate ${jev.name}?`}
          description={
            active
              ? 'It stops acting on events until you activate it. Events that arrive meanwhile are recorded as skipped turns.'
              : 'It acts on the events it listens to again, from the next one.'
          }
          confirm={active ? 'Pause decision agent' : 'Activate'}
          destructive={active}
          onConfirm={() => void changeStatus()}
        />
      ) : null}
      {can.write ? (
        <DuplicateAgentDialog
          open={duplicating}
          onOpenChange={setDuplicating}
          params={params}
          workspaceId={workspaceId}
          agentId={jev.id}
          onDuplicated={(copy) => {
            toast.success('Decision agent duplicated', {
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
          page={{ agent: { id: jev.id, name: jev.name }, flows: data.flows }}
          onDeleted={() => {
            toast.success('Decision agent deleted', { description: jev.name });
            router.push(`${base}/agents?tab=decision`);
          }}
        />
      ) : null}
    </>
  );
}

interface TabProps {
  params: TenantParams;
  canWrite: boolean;
  onSaved: (jev: JevDetail) => void;
  onStale: () => void;
}

const draftKeyOf = (name: string, purpose: string, rules: RulesDraft) =>
  JSON.stringify({ name, purpose, rules: fromRulesDraft(rules) });

/** Rules tab: name, purpose and the rules, saved together. */
function RulesTab({ params, page, canWrite, onSaved, onStale }: TabProps & { page: JevPage }) {
  const { jev } = page;
  const id = useId();
  const [name, setName] = useState(jev.name);
  const [purpose, setPurpose] = useState(jev.purpose);
  const [rules, setRules] = useState<RulesDraft>(() => toRulesDraft(jev.rules));
  const [base, setBase] = useState(() => ({
    at: jev.updatedAt,
    key: draftKeyOf(jev.name, jev.purpose, toRulesDraft(jev.rules)),
  }));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [ruleErrors, setRuleErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const dirty = draftKeyOf(name, purpose, rules) !== base.key;

  // A save elsewhere (or here) moves updatedAt: take it when nothing is being edited.
  useEffect(() => {
    if (jev.updatedAt === base.at || dirty) return;
    const fresh = toRulesDraft(jev.rules);
    setName(jev.name);
    setPurpose(jev.purpose);
    setRules(fresh);
    setBase({ at: jev.updatedAt, key: draftKeyOf(jev.name, jev.purpose, fresh) });
  }, [jev, base.at, dirty]);

  const granted = useMemo(
    () => page.contracts.filter((c) => jev.contracts.some((g) => g.id === c.id)),
    [page.contracts, jev.contracts],
  );

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || !canWrite) return;
    const checked = checkRulesDraft(rules);
    if (!checked.ok) {
      setRuleErrors(checked.errors);
      return;
    }
    setBusy(true);
    const result = await updateJevAction(params, jev.id, {
      expectedUpdatedAt: base.at,
      name,
      purpose,
      rules: fromRulesDraft(rules),
      ...noteOf(note),
    });
    setBusy(false);
    if (result.ok) {
      const next = result.value;
      setNote('');
      const fresh = toRulesDraft(next.rules);
      setRules(fresh);
      setName(next.name);
      setPurpose(next.purpose);
      setBase({ at: next.updatedAt, key: draftKeyOf(next.name, next.purpose, fresh) });
      setErrors({});
      setRuleErrors({});
      onSaved(next);
      toast.success(JEV_COPY.rulesSaved, { description: 'They apply to the next event.' });
      return;
    }
    const fields = result.fieldErrors ?? {};
    setErrors({
      ...(fields.name ? { name: fields.name } : {}),
      ...(fields.purpose ? { purpose: fields.purpose } : {}),
    });
    setRuleErrors(rulesErrorsOf(fields));
    toast.error('Could not save the rules', { description: result.error });
    if (result.code === 'conflict' || result.code === 'not_found') onStale();
  }

  return (
    <form onSubmit={save} noValidate className="grid gap-4">
      <Card>
        <CardHead title="About" description="What people see on the Agents page." />
        <CardContent className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-name`}>Name</Label>
            <Input
              id={`${id}-name`}
              value={name}
              maxLength={80}
              readOnly={!canWrite}
              onChange={(e) => setName(e.target.value)}
              aria-invalid={errors.name ? true : undefined}
              aria-describedby={errors.name ? `${id}-name-error` : undefined}
            />
            <FieldError id={`${id}-name-error`} message={errors.name} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-purpose`}>Purpose</Label>
            <Textarea
              id={`${id}-purpose`}
              rows={2}
              maxLength={500}
              value={purpose}
              readOnly={!canWrite}
              onChange={(e) => setPurpose(e.target.value)}
              aria-invalid={errors.purpose ? true : undefined}
              aria-describedby={errors.purpose ? `${id}-purpose-error` : undefined}
            />
            <FieldError id={`${id}-purpose-error`} message={errors.purpose} />
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHead
          title="Rules"
          description="The first rule that matches an event decides. Rules can only use the events it listens to and the contracts it is granted."
        />
        <CardContent>
          <JevRulesEditor
            value={rules}
            onChange={(next) => {
              setRules(next);
              setRuleErrors({});
            }}
            subscribes={jev.subscribes}
            granted={granted}
            contracts={page.contracts}
            errors={ruleErrors}
            readOnly={!canWrite}
          />
        </CardContent>
      </Card>
      {canWrite ? (
        <div className="flex flex-wrap items-end justify-end gap-2">
          {dirty ? (
            <ChangeNote
              value={note}
              onChange={setNote}
              disabled={busy}
              className="mr-auto w-full sm:w-auto sm:min-w-64 sm:flex-1"
            />
          ) : null}
          {dirty ? (
            <span className="text-[12.5px] text-muted-foreground">Unsaved changes</span>
          ) : null}
          <Button
            type="button"
            variant="outline"
            disabled={!dirty || busy}
            onClick={() => {
              const fresh = toRulesDraft(jev.rules);
              setName(jev.name);
              setPurpose(jev.purpose);
              setRules(fresh);
              setBase({ at: jev.updatedAt, key: draftKeyOf(jev.name, jev.purpose, fresh) });
              setErrors({});
              setRuleErrors({});
              setNote('');
            }}
          >
            Discard changes
          </Button>
          <Button type="submit" disabled={!dirty || busy} aria-disabled={!dirty || busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save rules
          </Button>
        </div>
      ) : null}
    </form>
  );
}

/** Access tab: the contracts it may call. A contract a rule calls stays until the rule changes. */
function AccessTab({ params, page, canWrite, onSaved, onStale }: TabProps & { page: JevPage }) {
  const { jev } = page;
  const id = useId();
  const current = jev.contracts.map((c) => c.id);
  const [chosen, setChosen] = useState<string[]>(current);
  const [busy, setBusy] = useState(false);
  const [confirmRisk, setConfirmRisk] = useState<string[] | null>(null);
  const currentKey = current.join(',');
  useEffect(() => setChosen(currentKey === '' ? [] : currentKey.split(',')), [currentKey]);
  const usedBy = jevRuleContracts(jev.rules);
  const dirty = [...chosen].sort().join(',') !== [...current].sort().join(',');
  const listed = page.contracts.filter((c) => c.status === 'active' || current.includes(c.id));

  async function save(confirmHighRisk: boolean) {
    setBusy(true);
    const result = await setJevAccessAction(params, jev.id, {
      expectedUpdatedAt: jev.updatedAt,
      contractIds: chosen,
      subscribes: jev.subscribes,
      ...(confirmHighRisk ? { confirmHighRisk: true } : {}),
    });
    setBusy(false);
    setConfirmRisk(null);
    if (result.ok) {
      onSaved(result.value);
      toast.success('Access saved', { description: 'Recorded on the ledger.' });
      return;
    }
    toast.error('Could not save access', { description: result.error });
    if (result.code === 'conflict' || result.code === 'not_found') onStale();
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !canWrite) return;
    const risky = page.contracts
      .filter((c) => c.risk === 'high' && chosen.includes(c.id) && !current.includes(c.id))
      .map((c) => c.name);
    if (risky.length > 0) {
      setConfirmRisk(risky);
      return;
    }
    void save(false);
  }

  return (
    <form onSubmit={submit} noValidate className="grid gap-4">
      <Card>
        <CardHead
          title="Contracts it may call"
          description="A decision agent acts only through these contracts. The gateway checks every call again."
        />
        <CardContent>
          {listed.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No contracts in this workspace yet.</p>
          ) : (
            <ul className="grid gap-1">
              {listed.map((contract) => {
                const checkboxId = `${id}-${contract.id}`;
                const rule = usedBy.get(contract.name);
                const locked = rule !== undefined && current.includes(contract.id);
                return (
                  <li
                    key={contract.id}
                    className="flex min-w-0 items-center gap-2.5 rounded-sm px-1 py-1.5"
                  >
                    <Checkbox
                      id={checkboxId}
                      checked={chosen.includes(contract.id)}
                      disabled={!canWrite || locked}
                      aria-describedby={locked ? `${checkboxId}-used` : undefined}
                      onCheckedChange={(checked) =>
                        setChosen((ids) =>
                          checked === true
                            ? [...ids, contract.id]
                            : ids.filter((x) => x !== contract.id),
                        )
                      }
                    />
                    <Label htmlFor={checkboxId} className="min-w-0 flex-1 font-normal">
                      <code className="block truncate font-mono text-[13px]" title={contract.name}>
                        {contract.name}
                      </code>
                      {locked ? (
                        <span
                          id={`${checkboxId}-used`}
                          className="block text-[12px] text-muted-foreground"
                        >
                          Called by {rule}
                        </span>
                      ) : null}
                    </Label>
                    <RiskBadge risk={contract.risk} className="flex-none" />
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
      {canWrite ? (
        <div className="flex justify-end">
          <Button type="submit" disabled={!dirty || busy} aria-disabled={!dirty || busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save access
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirmRisk !== null}
        onOpenChange={(open) => !open && setConfirmRisk(null)}
        busy={busy}
        title="Grant a high-risk contract?"
        description={
          <>
            <code className="font-mono">{(confirmRisk ?? []).join(', ')}</code> can move money or
            change bookings. Make sure its flow has a human approval step before any side effect.
          </>
        }
        confirm="Grant access"
        destructive
        onConfirm={() => void save(true)}
      />
    </form>
  );
}

/** Subscriptions tab: the events it listens to. An event a rule names stays until the rule changes. */
function SubscriptionsTab({
  params,
  jev,
  canWrite,
  onSaved,
  onStale,
}: TabProps & { jev: JevDetail }) {
  const id = useId();
  const [events, setEvents] = useState<string[]>(jev.subscribes);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const currentKey = jev.subscribes.join('\n');
  useEffect(() => setEvents(currentKey === '' ? [] : currentKey.split('\n')), [currentKey]);
  const dirty = [...events].sort().join('\n') !== [...jev.subscribes].sort().join('\n');
  const named = jevRuleEvents(jev.rules);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || !canWrite) return;
    const kept = [...named.keys()].find((event) => !events.includes(event));
    if (kept) {
      setError(JEV_COPY.unsubscribeUsed(kept, named.get(kept) ?? ''));
      return;
    }
    setBusy(true);
    const result = await setJevAccessAction(params, jev.id, {
      expectedUpdatedAt: jev.updatedAt,
      contractIds: jev.contracts.map((c) => c.id),
      subscribes: events,
    });
    setBusy(false);
    if (result.ok) {
      setError(undefined);
      onSaved(result.value);
      toast.success('Subscriptions saved', { description: 'Recorded on the ledger.' });
      return;
    }
    setError(result.fieldErrors?.subscribes ?? result.error);
    if (result.code === 'conflict' || result.code === 'not_found') onStale();
  }

  return (
    <form onSubmit={save} noValidate className="grid gap-4">
      <Card>
        <CardHead
          title="Listens to"
          description="Each event with one of these names starts a turn. Its rules decide what happens."
        />
        <CardContent>
          <Label htmlFor={`${id}-events`} className="sr-only">
            Add an event name
          </Label>
          <JevEventList
            id={`${id}-events`}
            value={events}
            onChange={(next) => {
              setEvents(next);
              setError(undefined);
            }}
            readOnly={!canWrite}
            error={error}
          />
        </CardContent>
      </Card>
      {canWrite ? (
        <div className="flex justify-end">
          <Button type="submit" disabled={!dirty || busy} aria-disabled={!dirty || busy}>
            {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
            Save subscriptions
          </Button>
        </div>
      ) : null}
    </form>
  );
}
