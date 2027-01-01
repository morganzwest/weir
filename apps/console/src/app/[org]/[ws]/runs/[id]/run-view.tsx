'use client';

// The Run page (T2.8, SPEC FR-75, FR-78, prototype main-pages.md §6, D-104, D-105): header with
// status, version and badges, the run actions the role allows, alerts for a waiting or failed run,
// KPIs, the step timeline beside the selected step's detail, the causation trace of the run's
// correlation (T2.9, D-109, live on its own) and the run's ledger entries. A run a Run flow or For
// each step started links to the run that started it, and a run that started others lists them
// (D-244, D-246). Every live `runs`
// message of this run's correlation, and every touch of this run, refetches the run and its
// ledger card.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { CausationTrace, RunChildView, RunDetail, RunLedgerItem } from '@weir/core';
import {
  APPROVAL_SHEET_PARAM,
  isActiveRunStatus,
  RUN_STEP_PARAM,
  runVersionLabel,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  HashText,
  KpiCard,
  StatusBadge,
} from '@weir/ui';
import {
  CircleX,
  CornerDownRight,
  Cpu,
  GitCommitHorizontal,
  Hourglass,
  ListChecks,
  PoundSterling,
  Timer,
  UserCheck,
  Workflow,
} from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  type RunsActionResult,
  runDetailAction,
  runLedgerAction,
} from '../../../../../actions/runs';
import {
  type LiveSignal,
  liveQueryKey,
  useLiveTopic,
} from '../../../../../components/live/live-provider';
import { CausationTracePanel } from '../../../../../components/trace/causation-trace-panel';
import { copyText } from '../../../../../lib/copy-text';
import { formatDateTime, formatTime } from '../../../../../lib/events/format';
import {
  agentCallCount,
  formatCost,
  formatDuration,
  formatInteger,
  formatSla,
  formatWholeDuration,
  pluralise,
  retryRepeatsCopy,
  runDurationMs,
  stepsKpi,
  waitTimeoutCopy,
} from '../../../../../lib/runs/format';
import { useNow } from '../../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../../server/tenant-context';
import { RunActions } from './run-actions';
import { StepDetail, type StepTab, stepTabFor } from './step-detail';
import { StepTimeline } from './step-timeline';

function unwrap<T>(result: RunsActionResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.error);
}

export interface RunViewProps {
  params: TenantParams;
  base: string;
  workspaceId: string;
  timeZone: string;
  canOperate: boolean;
  initialRun: RunDetail;
  initialLedger: RunLedgerItem[];
  initialTrace?: CausationTrace | undefined;
  initialStepId: string | null;
}

export function RunView(props: RunViewProps) {
  const { params, base, workspaceId, timeZone, canOperate } = props;
  const runId = props.initialRun.id;
  const queryClient = useQueryClient();
  const runKey = liveQueryKey(workspaceId, 'runs', 'run', runId);

  const detail = useQuery({
    queryKey: [...runKey, 'detail'],
    queryFn: async () => unwrap(await runDetailAction(params, runId)),
    initialData: props.initialRun,
  });
  const ledger = useQuery({
    queryKey: [...runKey, 'ledger'],
    queryFn: async () => unwrap(await runLedgerAction(params, runId)),
    initialData: props.initialLedger,
  });
  const run = detail.data;

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: liveQueryKey(workspaceId, 'runs', 'run', runId),
    });
  }, [queryClient, workspaceId, runId]);

  // Only this run's chain (ledger messages) and this run's wake-ups (touches) matter here.
  const correlationId = run.correlationId;
  const onSignal = useCallback(
    (signal: LiveSignal) => {
      if (
        signal.kind === 'stale' ||
        (signal.kind === 'message' &&
          (signal.message.correlationId === correlationId ||
            signal.message.subject.id === runId)) ||
        (signal.kind === 'touch' &&
          (signal.touch.subject === null || signal.touch.subject.id === runId))
      ) {
        refresh();
      }
    },
    [correlationId, runId, refresh],
  );
  useLiveTopic('runs', undefined, { invalidate: false, onSignal });

  const active = isActiveRunStatus(run.status);
  const now = useNow(active);

  // The selected step: from the URL, else the latest step (prototype).
  const [picked, setPicked] = useState<string | null>(props.initialStepId);
  const selected = useMemo(
    () => run.steps.find((step) => step.id === picked) ?? run.steps.at(-1) ?? null,
    [run.steps, picked],
  );
  // The tab people chose; a newly selected step opens on its type's default (Agent reasoning
  // for agent steps, Output otherwise, prototype §6.4).
  const [chosenTab, setChosenTab] = useState<StepTab | null>(null);
  const tab = stepTabFor(selected, chosenTab);
  const selectStep = useCallback((stepId: string) => {
    setPicked(stepId);
    setChosenTab(null);
  }, []);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (picked && run.steps.some((step) => step.id === picked)) {
      url.searchParams.set(RUN_STEP_PARAM, picked);
    } else {
      url.searchParams.delete(RUN_STEP_PARAM);
    }
    const next = `${url.pathname}${url.search}`;
    if (next !== `${window.location.pathname}${window.location.search}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  }, [picked, run.steps]);

  // Model calls, not agent steps: a step's tool loop or fallback makes several (its Usage row).
  const agentCalls = agentCallCount(run.steps);

  return (
    <>
      <RunHeader
        run={run}
        base={base}
        timeZone={timeZone}
        actions={
          <>
            {canOperate ? (
              <RunActions run={run} base={base} params={params} onChanged={refresh} />
            ) : null}
            {/* Every role may open the flow (prototype §6.1: "always if flow exists"). */}
            {run.flow.deleted ? null : (
              <Button variant="ghost" asChild>
                <Link href={`${base}/flows/${encodeURIComponent(run.flowId)}`}>
                  <Workflow aria-hidden="true" />
                  Open flow
                </Link>
              </Button>
            )}
          </>
        }
      />
      <RunAlerts run={run} now={now} base={base} />
      <div className="mb-4 grid grid-cols-2 gap-4 lg:grid-cols-4">
        <KpiCard
          size="compact"
          label="Duration"
          icon={Timer}
          // Ticks from the browser's clock, so the server's render differs by a moment.
          value={<span suppressHydrationWarning>{formatDuration(runDurationMs(run, now))}</span>}
        />
        <KpiCard size="compact" label="Steps" icon={ListChecks} value={stepsKpi(run.steps)} />
        <KpiCard
          size="compact"
          label="Agent tokens"
          icon={Cpu}
          value={`${formatInteger(run.tokens)} in ${pluralise(agentCalls, 'call')}`}
        />
        <KpiCard
          size="compact"
          label="Agent cost"
          icon={PoundSterling}
          value={formatCost(run.costMicroPence)}
        />
      </div>
      {/* grid-cols-1 and min-w-0: long step output must scroll inside its card, not widen the page (360 px). */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <Card className="min-w-0">
          <CardHeader>
            <div>
              <CardTitle>
                <h2>Steps</h2>
              </CardTitle>
              <CardDescription>
                Checkpointed in order. Select a step for its input, output and reasoning.
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            {run.steps.length === 0 && !run.next && !(run.endedAt && !active) ? (
              <p className="text-[13px] text-muted-foreground">No steps yet.</p>
            ) : (
              <StepTimeline
                run={run}
                selectedId={selected?.id ?? null}
                now={now}
                timeZone={timeZone}
                onSelect={selectStep}
              />
            )}
          </CardContent>
        </Card>
        <Card className="min-w-0 self-start lg:sticky lg:top-0">
          <CardContent className="pt-5">
            <StepDetail
              step={selected}
              runQueued={run.status === 'queued'}
              tab={tab}
              onTabChange={setChosenTab}
              timeZone={timeZone}
              base={base}
              now={now}
            />
          </CardContent>
        </Card>
      </div>
      {run.children.length > 0 ? (
        <ChildRuns runs={run.children} base={base} timeZone={timeZone} />
      ) : null}
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card className="min-w-0 self-start">
          <CardHeader>
            <div>
              <CardTitle>
                <h2>Causation trace</h2>
              </CardTitle>
              <CardDescription>Everything in this correlation chain</CardDescription>
            </div>
          </CardHeader>
          <CardContent>
            <CausationTracePanel
              params={params}
              workspaceId={workspaceId}
              base={base}
              correlationId={run.correlationId}
              timeZone={timeZone}
              highlightId={run.id}
              initialTrace={props.initialTrace}
            />
          </CardContent>
        </Card>
        <Card className="min-w-0 self-start">
          <CardHeader>
            <div>
              <CardTitle>
                <h2>Ledger entries</h2>
              </CardTitle>
              <CardDescription>Append-only records written by this run</CardDescription>
            </div>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link href={`${base}/ledger?${new URLSearchParams({ q: run.correlationId })}`}>
                  Open ledger
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            <RunLedger entries={ledger.data} timeZone={timeZone} />
          </CardContent>
        </Card>
      </div>
    </>
  );
}

function RunHeader({
  run,
  base,
  timeZone,
  actions,
}: {
  run: RunDetail;
  base: string;
  timeZone: string;
  actions: React.ReactNode;
}) {
  const copyCorrelation = () => copyText(run.correlationId, 'Correlation ID copied');
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="font-semibold text-2xl leading-[1.15] tracking-[-0.02em]">
            {run.flowName}
          </h1>
          <StatusBadge status={run.status} />
          <Badge variant="outline">
            <GitCommitHorizontal aria-hidden="true" />
            {runVersionLabel(run.flowVersion, run.draftRevision)}
          </Badge>
          {run.test ? <Badge variant="outline">Test run</Badge> : null}
          {run.replayOf ? (
            <Badge variant="outline" asChild>
              <Link href={`${base}/runs/${encodeURIComponent(run.replayOf)}`}>
                Replay of {run.replayOf}
              </Link>
            </Badge>
          ) : null}
          {run.resumes > 0 ? <Badge variant="outline">Resumed {run.resumes}×</Badge> : null}
        </div>
        {run.parent ? (
          // D-244: the run a Run flow or For each step started this one from.
          <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground">
            <CornerDownRight aria-hidden="true" className="size-3.5" />
            Started by
            <Link
              href={`${base}/runs/${encodeURIComponent(run.parent.runId)}`}
              className="rounded-sm font-medium text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {run.parent.flowName}
            </Link>
            {run.parent.stepName ? <span>· {run.parent.stepName}</span> : null}
            {run.parent.item !== null ? <span>· Item {run.parent.item + 1}</span> : null}
            {run.parent.waits ? null : <span>· did not wait</span>}
          </p>
        ) : null}
        <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
          <span className="font-mono text-foreground">{run.id}</span>
          {run.startedAt ? (
            <span>
              Started{' '}
              <time dateTime={run.startedAt}>{formatDateTime(run.startedAt, timeZone)}</time>
            </span>
          ) : (
            <span>
              Queued <time dateTime={run.createdAt}>{formatDateTime(run.createdAt, timeZone)}</time>
            </span>
          )}
          <span>
            Trigger{' '}
            <Link
              href={`${base}/events?${new URLSearchParams({ event: run.eventId })}`}
              className="rounded-sm font-mono text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {run.eventName}
            </Link>
          </span>
          <span className="inline-flex items-center gap-1">
            Correlation{' '}
            <button
              type="button"
              onClick={() => void copyCorrelation()}
              title="Copy correlation ID"
              aria-label={`Copy correlation ID ${run.correlationId}`}
              className="cursor-copy rounded-sm font-mono text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
            >
              {run.correlationId}
            </button>
          </span>
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">{actions}</div>
    </div>
  );
}

/** "{error}." without doubling a full stop the error already has. */
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

function RunAlerts({ run, now, base }: { run: RunDetail; now: number; base: string }) {
  const waiting = run.waiting;
  const repeats = retryRepeatsCopy(run.steps);
  return (
    <>
      {waiting?.kind === 'approval' ? (
        // A note, not an alert: its duration ticks and must not be announced every second.
        <Alert variant="warning" role="note" className="mb-4">
          <UserCheck aria-hidden="true" />
          <AlertTitle>
            Waiting for a person: {waiting.approval?.title ?? waiting.stepName}
          </AlertTitle>
          <AlertDescription>
            Paused for{' '}
            <span suppressHydrationWarning>
              {formatWholeDuration(now - Date.parse(waiting.since))}
            </span>
            .{waiting.sla ? ` SLA ${formatSla(waiting.sla)}.` : ''} The run holds no compute while
            it waits.
          </AlertDescription>
          {waiting.approval ? (
            // Prototype: "Review now" opens the approval in the inbox (T4.2, D-135).
            <div className="col-start-2 mt-2">
              <Button variant="outline" size="sm" asChild>
                <Link
                  href={`${base}/approvals?${APPROVAL_SHEET_PARAM}=${encodeURIComponent(waiting.approval.id)}`}
                >
                  Review now
                </Link>
              </Button>
            </div>
          ) : null}
        </Alert>
      ) : null}
      {waiting?.kind === 'wait' ? (
        <Alert variant="info" role="note" className="mb-4">
          <Hourglass aria-hidden="true" />
          <AlertTitle>Awaiting {waiting.event}</AlertTitle>
          <AlertDescription>
            {waiting.match === 'correlationId'
              ? `Resumes when an event with correlation ${run.correlationId} arrives.`
              : `Resumes when an event with a matching ${waiting.match} arrives.`}{' '}
            <span suppressHydrationWarning>{waitTimeoutCopy(waiting.timeoutAt, now) ?? ''}</span>
          </AlertDescription>
        </Alert>
      ) : null}
      {waiting?.kind === 'children' ? (
        <Alert variant="info" role="note" className="mb-4">
          <Hourglass aria-hidden="true" />
          <AlertTitle>Waiting for other flows: {waiting.stepName}</AlertTitle>
          <AlertDescription>
            {waiting.active === 1
              ? `1 run of ${waiting.total} is still going.`
              : `${waiting.active} runs of ${waiting.total} are still going.`}{' '}
            The run resumes when they finish, and the wait counts towards its timeout.
          </AlertDescription>
        </Alert>
      ) : null}
      {run.status === 'failed' ? (
        <Alert variant="danger" className="mb-4">
          <CircleX aria-hidden="true" />
          <AlertTitle>Run failed</AlertTitle>
          <AlertDescription>
            {run.error ? `${sentence(run.error)} ` : ''}Retrying resumes from the failed step;
            completed steps are memoised and not run again.{repeats ? ` ${repeats}` : ''}
          </AlertDescription>
        </Alert>
      ) : null}
    </>
  );
}

/** D-244: the runs this run's Run flow and For each steps started, oldest first. */
function ChildRuns({
  runs,
  base,
  timeZone,
}: {
  runs: readonly RunChildView[];
  base: string;
  timeZone: string;
}) {
  return (
    <Card className="mt-4 min-w-0">
      <CardHeader>
        <div>
          <CardTitle>
            <h2>Child runs</h2>
          </CardTitle>
          <CardDescription>
            Runs this run started. Cancelling this run cancels the ones it waits for.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        <ul aria-label="Child runs" className="divide-y">
          {runs.map((child) => (
            <li
              key={child.runId}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 first:pt-0 last:pb-0"
            >
              <StatusBadge status={child.status} />
              <div className="min-w-0 flex-1">
                <Link
                  href={`${base}/runs/${encodeURIComponent(child.runId)}`}
                  className="rounded-sm font-medium text-[13px] underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {child.flowName}
                </Link>
                <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-muted-foreground">
                  <span className="font-mono">{child.runId}</span>
                  {child.stepName ? <span>{child.stepName}</span> : null}
                  {child.item !== null ? <span>Item {child.item + 1}</span> : null}
                  {child.attempt > 1 ? <span>Attempt {child.attempt}</span> : null}
                </div>
                {child.error && child.status !== 'completed' ? (
                  <p className="truncate text-[12px] text-danger" title={child.error}>
                    {child.error}
                  </p>
                ) : null}
              </div>
              {child.waits ? null : <Badge variant="outline">Not waited for</Badge>}
              {child.test ? <Badge variant="outline">Test run</Badge> : null}
              <time
                dateTime={child.createdAt}
                className="whitespace-nowrap text-muted-foreground text-xs tabular-nums"
              >
                {formatTime(child.createdAt, timeZone)}
              </time>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

function RunLedger({ entries, timeZone }: { entries: RunLedgerItem[]; timeZone: string }) {
  if (entries.length === 0) {
    return <p className="text-[13px] text-muted-foreground">No entries yet.</p>;
  }
  return (
    <ol aria-label="Ledger entries of this run" className="divide-y">
      {entries.map((entry) => (
        <li key={entry.seq} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
          <Badge variant="outline" className="font-mono">
            #{entry.seq}
          </Badge>
          <div className="min-w-0 flex-1">
            <div className="text-[13px]">{entry.summary}</div>
            <div className="flex min-w-0 items-center gap-1">
              <HashText value={entry.hash} chars={16} />
              <span aria-hidden="true" className="text-muted-foreground text-xs">
                ←
              </span>
              <span className="sr-only">follows</span>
              <HashText value={entry.prevHash} chars={16} />
            </div>
          </div>
          <time
            dateTime={entry.ts}
            className="whitespace-nowrap text-muted-foreground text-xs tabular-nums"
          >
            {formatTime(entry.ts, timeZone)}
          </time>
        </li>
      ))}
    </ol>
  );
}
