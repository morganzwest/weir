'use client';

// The Overview dashboard (T6.4, SPEC FR-05, D-69, D-146, D-312; prototype "Mixed" artboard):
// the header with saved views, time range and the Live indicator; problem strips; six KPI tiles
// with sparklines that tint when unhealthy; the hero (runs by outcome with the success-rate band)
// beside "Needs a person"; then the view's widgets on a 12-column grid, problems first. Six live
// queries, each refreshed at most every 2 s (health every 5 s) and once a minute so the windows
// move on a quiet workspace: traffic and range events on `events`, work and range runs on `runs`,
// the approvals summary on `approvals`, and health on `ledger` (which carries every entry).

import { useQuery } from '@tanstack/react-query';
import type {
  ApprovalListItem,
  OverviewApprovals,
  OverviewEvents,
  OverviewHealth,
  OverviewRuns,
  OverviewTraffic,
  OverviewWork,
} from '@weir/core';
import {
  cn,
  KpiCard,
  LiveDot,
  PageHeader,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StatusBadge,
  tabsListVariants,
} from '@weir/ui';
import { CircleX, Clock, TriangleAlert } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import {
  type OverviewActionResult,
  overviewApprovalsAction,
  overviewEventsAction,
  overviewHealthAction,
  overviewRunsAction,
  overviewTrafficAction,
  overviewWorkAction,
} from '../../../../actions/overview';
import { liveQueryKey, useLiveStatus } from '../../../../components/live/live-provider';
import { useLiveRefresh } from '../../../../components/live/use-live-refresh';
import {
  changeText,
  durationTone,
  formatRate,
  formatSeconds,
  formatSpend,
  formatWait,
  OVERVIEW_VIEW_LABELS,
  OVERVIEW_VIEWS,
  type OverviewView,
  orderWidgets,
  overviewProblems,
  type ProblemStrip,
  packSpans,
  RANGE_OPTIONS,
  type RangeValue,
  rangeCaption,
  rangeLabel,
  spendTone,
  successChange,
  successTone,
  type Tone,
  type WidgetId,
} from '../../../../lib/overview/dashboard';
import { formatInteger } from '../../../../lib/runs/format';
import { useNow } from '../../../../lib/runs/use-now';
import type { TenantParams } from '../../../../server/tenant-context';
import {
  AgentsWidget,
  BudgetWidget,
  FeedWidget,
  GuardrailsWidget,
  IntegrationsWidget,
  JevWidget,
  KnowledgeWidget,
  LedgerWidget,
  TrafficWidget,
} from './health-widgets';
import { NeedsAPerson } from './needs-a-person';
import { FlowHealthWidget, FunnelWidget, HeatWidget, RecentRunsWidget } from './run-widgets';
import { RunsChart } from './runs-chart';
import { GridCell, Sparkline, WidgetCard } from './widget-parts';

const MINUTE = 60_000;

function unwrap<T>(result: OverviewActionResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

export interface OverviewInitial {
  traffic: OverviewTraffic;
  work: OverviewWork;
  approvals: OverviewApprovals;
  pending: ApprovalListItem[];
  runs: OverviewRuns;
  events: OverviewEvents;
  health: OverviewHealth;
}

const STRIP_STYLE = {
  danger: { icon: CircleX, className: 'bg-danger-bg text-danger border-danger/30' },
  warning: { icon: TriangleAlert, className: 'bg-warning-bg text-warning border-warning/30' },
  approval: { icon: Clock, className: 'bg-approval-bg text-approval border-approval/30' },
} as const;

function ProblemStrips({ strips }: { strips: ProblemStrip[] }) {
  if (strips.length === 0) return null;
  return (
    <section aria-label="Problems" className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      {strips.map((strip) => {
        const style = STRIP_STYLE[strip.tone];
        const Icon = style.icon;
        return (
          <div
            key={strip.key}
            data-problem={strip.key}
            role={strip.tone === 'danger' ? 'alert' : undefined}
            className={cn(
              'flex items-start gap-2.5 rounded-[14px] border px-4 py-3 text-[13px]',
              style.className,
            )}
          >
            <Icon aria-hidden="true" className="mt-0.5 size-4 flex-none" />
            <p className="min-w-0 flex-1 text-foreground">
              <strong className="font-semibold">{strip.title}</strong> {strip.detail}
            </p>
            <Link
              href={strip.href}
              className="flex-none rounded-sm font-medium underline underline-offset-3 outline-none hover:decoration-2 focus-visible:ring-2 focus-visible:ring-ring"
            >
              {strip.action}
            </Link>
          </div>
        );
      })}
    </section>
  );
}

const SPARK_TONE: Record<Tone, string> = {
  default: 'text-muted-foreground',
  danger: 'text-danger',
  warning: 'text-warning',
  approval: 'text-approval',
};

function Tile({
  id,
  label,
  value,
  description,
  tone = 'default',
  spark,
  sparkClass,
  href,
}: {
  id: string;
  label: string;
  value: ReactNode;
  description: ReactNode;
  tone?: Tone;
  spark: readonly (number | null)[];
  sparkClass?: string | undefined;
  href: string;
}) {
  return (
    <KpiCard
      data-kpi={id}
      label={label}
      value={value}
      description={description}
      tone={tone}
      href={href}
      linkAs={Link}
      chart={<Sparkline values={spark} className={sparkClass ?? SPARK_TONE[tone]} />}
    />
  );
}

export function OverviewDashboard({
  params,
  base,
  workspaceId,
  workspaceName,
  view,
  range,
  canDecide,
  initial,
}: {
  params: TenantParams;
  base: string;
  workspaceId: string;
  workspaceName: string;
  view: OverviewView;
  range: RangeValue;
  canDecide: boolean;
  initial: OverviewInitial;
}) {
  const router = useRouter();
  const live = useLiveStatus() === 'live';
  const trafficKey = liveQueryKey(workspaceId, 'events', 'overview');
  const eventsKey = liveQueryKey(workspaceId, 'events', 'overview', 'range', range);
  const workKey = liveQueryKey(workspaceId, 'runs', 'overview');
  const runsKey = liveQueryKey(workspaceId, 'runs', 'overview', 'range', range);
  const approvalsKey = liveQueryKey(workspaceId, 'approvals', 'overview');
  const healthKey = liveQueryKey(workspaceId, 'ledger', 'overview', 'range', range);
  // One throttled refresh per topic prefix: each covers the keys under it.
  useLiveRefresh('events', liveQueryKey(workspaceId, 'events', 'overview'));
  useLiveRefresh('runs', liveQueryKey(workspaceId, 'runs', 'overview'));
  useLiveRefresh('approvals', approvalsKey);
  useLiveRefresh('ledger', liveQueryKey(workspaceId, 'ledger', 'overview'), 5_000);

  const traffic = useQuery({
    queryKey: trafficKey,
    queryFn: async () => unwrap(await overviewTrafficAction(params)),
    initialData: initial.traffic,
    refetchInterval: MINUTE,
  }).data;
  const work = useQuery({
    queryKey: workKey,
    queryFn: async () => unwrap(await overviewWorkAction(params)),
    initialData: initial.work,
    refetchInterval: MINUTE,
  }).data;
  const approvals = useQuery({
    queryKey: approvalsKey,
    queryFn: async () => unwrap(await overviewApprovalsAction(params)),
    initialData: initial.approvals,
    refetchInterval: MINUTE,
  }).data;
  const runs = useQuery({
    queryKey: runsKey,
    queryFn: async () => unwrap(await overviewRunsAction(params, range)),
    initialData: initial.runs,
    refetchInterval: MINUTE,
  }).data;
  const events = useQuery({
    queryKey: eventsKey,
    queryFn: async () => unwrap(await overviewEventsAction(params, range)),
    initialData: initial.events,
    refetchInterval: MINUTE,
  }).data;
  const health = useQuery({
    queryKey: healthKey,
    queryFn: async () => unwrap(await overviewHealthAction(params, range)),
    initialData: initial.health,
    refetchInterval: MINUTE,
  }).data;

  // Relative times move every 30 s; live durations tick in their own cells.
  const now = useNow(true, 30_000);
  const rangeName = rangeLabel(range);

  const strips = overviewProblems({
    base,
    now,
    flows: runs.flows,
    integrations: health.integrations,
    knowledge: health.knowledge.sources,
    approvals,
    handoffs: health.handoffs,
  });

  const problems = new Set<WidgetId>();
  if (runs.flows.some((f) => f.status === 'failing')) problems.add('flowHealth');
  if (health.integrations.some((i) => i.health === 'error' || i.health === 'degraded')) {
    problems.add('integrations');
  }
  if (health.knowledge.sources.some((s) => s.health === 'error')) problems.add('knowledge');
  if ((health.ledger.verifiedFailures ?? 0) > 0) problems.add('ledger');
  const hidden = new Set<WidgetId>(health.jev ? [] : ['jev']);
  const widgets = orderWidgets(view, problems, hidden);
  const widgetCount = widgets.length + (widgets.includes('hero') ? 1 : 0);
  const packed = widgets.filter((id): id is Exclude<WidgetId, 'hero'> => id !== 'hero');
  const spans = packSpans(packed);

  // KPIs.
  const hourRate = work.finished === 0 ? null : work.succeeded / work.finished;
  const upToNow = runs.buckets.slice(0, runs.nowIndex + 1);
  const waitingPeople = approvals.pending + health.handoffs.open;
  const oldest = [approvals.oldestAt, health.handoffs.oldestAt]
    .filter((v): v is string => v !== null)
    .map((v) => Date.parse(v))
    .sort((a, b) => a - b)[0];
  const budgetPct =
    health.budget.dailyBudgetPence > 0
      ? Math.round(
          (health.budget.todayMicroPence / 1_000_000 / health.budget.dailyBudgetPence) * 100,
        )
      : null;
  let cumulative = 0;
  const spendSpark = health.spendBuckets.slice(0, runs.nowIndex + 1).map((v) => {
    cumulative += v;
    return cumulative;
  });
  const failingFlows = runs.flows.filter((f) => f.status === 'failing');
  const busiest = runs.totals.busiest === null ? null : runs.buckets[runs.totals.busiest];
  const busiestCount = busiest
    ? busiest.succeeded + busiest.failed + busiest.inFlight + busiest.cancelled
    : 0;

  const viewHref = (v: OverviewView, r: RangeValue) => {
    const search = new URLSearchParams();
    if (v !== 'operations') search.set('view', v);
    if (r !== 'today') search.set('range', r);
    const query = search.toString();
    return `${base}/overview${query ? `?${query}` : ''}`;
  };

  const renderWidget = (id: WidgetId): ReactNode => {
    switch (id) {
      case 'hero':
        return (
          <div key="hero" className="col-span-12 grid grid-cols-12 gap-4">
            <WidgetCard
              id="hero"
              title="Runs and success rate"
              caption={rangeCaption(range)}
              action={{ href: `${base}/runs`, label: 'All runs' }}
              span={8}
            >
              <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
                <div>
                  <div className="text-[12.5px] text-muted-foreground">Runs</div>
                  <div className="font-bold font-heading text-[26px] tabular-nums leading-tight">
                    {formatInteger(runs.totals.runs)}
                  </div>
                </div>
                <div>
                  <div className="text-[12.5px] text-muted-foreground">Success rate</div>
                  <div
                    className={cn(
                      'font-bold font-heading text-[26px] tabular-nums leading-tight',
                      successTone(runs.totals.successRate) === 'danger' && 'text-danger',
                    )}
                  >
                    {formatRate(runs.totals.successRate)}
                  </div>
                </div>
                <div>
                  <div className="text-[12.5px] text-muted-foreground">Duration p50 / p95</div>
                  <div className="font-bold font-heading text-[26px] tabular-nums leading-tight">
                    {formatSeconds(runs.totals.p50Ms)}
                    <span className="font-normal text-[17px] text-muted-foreground">
                      {' '}
                      / {formatSeconds(runs.totals.p95Ms)}
                    </span>
                  </div>
                </div>
                {failingFlows.length > 0 ? (
                  <div className="min-w-0">
                    <div className="text-[12.5px] text-muted-foreground">Failing now</div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      {failingFlows.slice(0, 3).map((f) => (
                        <StatusBadge key={f.id} status="failed" label={f.name} />
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
              <ul
                aria-label="Legend"
                className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground text-xs"
              >
                <li className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-success" />
                  Succeeded {formatInteger(runs.totals.succeeded)}
                </li>
                <li className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-danger" />
                  Failed {formatInteger(runs.totals.failed)}
                </li>
                <li className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-warning" />
                  Waiting or running {formatInteger(runs.totals.inFlight)}
                </li>
                <li className="flex items-center gap-1.5">
                  <span aria-hidden="true" className="h-0.5 w-3 bg-foreground" />
                  Success rate per {runs.unit}
                </li>
              </ul>
              <div className="mt-3">
                {runs.totals.runs === 0 ? (
                  <p className="py-10 text-center text-[13px] text-muted-foreground">
                    No runs {range === 'today' ? 'today' : 'in this range'} yet. Runs appear when an
                    event triggers a published flow.
                  </p>
                ) : (
                  <RunsChart buckets={runs.buckets} nowIndex={runs.nowIndex} />
                )}
              </div>
              <p className="mt-auto flex flex-wrap gap-x-6 gap-y-1 border-t pt-3 text-muted-foreground text-xs">
                <span>
                  Busiest {runs.unit}{' '}
                  <strong className="text-foreground">
                    {busiest ? `${busiest.label}, ${formatInteger(busiestCount)} runs` : 'none yet'}
                  </strong>
                </span>
                <span>
                  Retried steps{' '}
                  <strong className="text-foreground">
                    {formatInteger(runs.totals.retriedSteps)}
                  </strong>
                </span>
                <span>
                  Cancelled{' '}
                  <strong className="text-foreground">
                    {formatInteger(runs.totals.cancelled)}
                  </strong>
                </span>
                <span>
                  Started by agents{' '}
                  <strong className="text-agent">
                    {runs.totals.runs === 0
                      ? '–'
                      : formatRate(runs.totals.startedByAgents / runs.totals.runs, 0)}
                  </strong>
                </span>
              </p>
            </WidgetCard>
            <NeedsAPerson
              params={params}
              base={base}
              workspaceId={workspaceId}
              initialItems={initial.pending}
              handoffs={health.handoffs}
              canDecide={canDecide}
              className="col-span-12 lg:col-span-4"
            />
          </div>
        );
      case 'flowHealth':
        return <FlowHealthWidget key={id} base={base} flows={runs.flows} rangeName={rangeName} />;
      case 'recentRuns':
        return (
          <RecentRunsWidget
            key={id}
            base={base}
            runs={work.recentRuns}
            sources={work.recentSources}
          />
        );
      case 'agents':
        return <AgentsWidget key={id} base={base} agents={health.agents} budget={health.budget} />;
      case 'budget':
        return <BudgetWidget key={id} budget={health.budget} />;
      case 'guardrails':
        return (
          <GuardrailsWidget
            key={id}
            base={base}
            guardrails={health.guardrails}
            rangeName={rangeName}
          />
        );
      case 'ledger':
        return (
          <LedgerWidget
            key={id}
            base={base}
            ledger={health.ledger}
            rangeName={rangeName}
            now={now}
          />
        );
      case 'traffic':
        return <TrafficWidget key={id} events={events} rangeName={rangeName} />;
      case 'integrations':
        return <IntegrationsWidget key={id} base={base} integrations={health.integrations} />;
      case 'feed':
        return <FeedWidget key={id} base={base} feed={health.feed} now={now} live={live} />;
      case 'funnel':
        return (
          <FunnelWidget
            key={id}
            events={events}
            runs={{ runs: runs.totals.runs, succeeded: runs.totals.succeeded }}
            rangeName={rangeName}
          />
        );
      case 'jev':
        return health.jev ? <JevWidget key={id} jev={health.jev} rangeName={rangeName} /> : null;
      case 'heat':
        return <HeatWidget key={id} heat={runs.heat} />;
      case 'knowledge':
        return <KnowledgeWidget key={id} base={base} knowledge={health.knowledge} now={now} />;
    }
  };

  return (
    <div className="flex flex-col gap-4" data-overview data-view={view} data-range={range}>
      <PageHeader
        className="mb-1"
        title="Overview"
        description={`${workspaceName} · ${OVERVIEW_VIEW_LABELS[view]} view · ${widgetCount} widgets`}
        actions={
          <>
            <nav aria-label="Saved views">
              <ul className={tabsListVariants({ variant: 'pill' })}>
                {OVERVIEW_VIEWS.map((v) => (
                  <li key={v}>
                    <Link
                      href={viewHref(v, range)}
                      aria-current={v === view ? 'page' : undefined}
                      className={cn(
                        'inline-flex h-7 items-center rounded-md px-3 font-medium text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                        v === view
                          ? 'bg-background text-foreground shadow-xs'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {OVERVIEW_VIEW_LABELS[v]}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
            <Select
              value={range}
              onValueChange={(r) => router.push(viewHref(view, r as RangeValue))}
            >
              <SelectTrigger aria-label="Time range" size="sm" className="w-[150px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RANGE_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="inline-flex h-8 items-center rounded-[10px] border px-2.5">
              <LiveDot live={live} label={live ? 'Live' : 'Connecting'} />
            </span>
          </>
        }
      />

      <ProblemStrips strips={strips} />

      <section
        aria-label="Key figures"
        className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"
      >
        <Tile
          id="events"
          label="Events per minute"
          value={(traffic.last15 / 15).toFixed(1)}
          description={changeText(traffic.last15, traffic.previous15, 'the 15 minutes before')}
          spark={traffic.buckets.map((b) => b.accepted + b.blocked)}
          href={`${base}/events`}
        />
        <Tile
          id="runs"
          label="Active runs"
          value={formatInteger(work.activeRuns)}
          description={`${formatInteger(work.waitingRuns)} waiting for a person or event`}
          spark={upToNow.map((b) => b.succeeded + b.failed + b.inFlight + b.cancelled)}
          href={`${base}/runs`}
        />
        <Tile
          id="success"
          label="Success, this hour"
          value={formatRate(hourRate, 0)}
          description={successChange(hourRate, runs.totals.successRate, rangeName)}
          tone={successTone(hourRate)}
          spark={upToNow.map((b) => b.successRate)}
          href={`${base}/runs`}
        />
        <Tile
          id="duration"
          label="p95 duration"
          value={formatSeconds(runs.totals.p95Ms)}
          description={`p50 ${formatSeconds(runs.totals.p50Ms)}, ${rangeName.toLowerCase()}`}
          tone={durationTone(runs.buckets[runs.nowIndex]?.p95Ms ?? null, runs.totals.p95Ms)}
          spark={upToNow.map((b) => b.p95Ms)}
          href={`${base}/runs`}
        />
        <Tile
          id="people"
          label="Needs a person"
          value={formatInteger(waitingPeople)}
          description={
            <span suppressHydrationWarning>
              {oldest === undefined ? 'Nothing waiting' : `Oldest ${formatWait(now - oldest)}`}
            </span>
          }
          tone={waitingPeople > 0 ? 'approval' : 'default'}
          spark={upToNow.map((b) => b.approvals)}
          href={`${base}/approvals`}
        />
        <Tile
          id="spend"
          label="Agent spend"
          value={formatSpend(health.budget.todayMicroPence)}
          description={
            budgetPct === null
              ? 'Today, no daily budget set'
              : `${budgetPct}% of £${(health.budget.dailyBudgetPence / 100).toFixed(2)} daily budget`
          }
          tone={spendTone(health.budget.todayMicroPence, health.budget.dailyBudgetPence)}
          spark={spendSpark}
          sparkClass={
            spendTone(health.budget.todayMicroPence, health.budget.dailyBudgetPence) === 'default'
              ? 'text-agent'
              : undefined
          }
          href={`${base}/agents`}
        />
      </section>

      <div className="grid grid-cols-12 gap-4">
        {widgets.includes('hero') ? renderWidget('hero') : null}
        {packed.map((id, i) => (
          <GridCell key={id} span={spans[i] ?? 12}>
            {renderWidget(id)}
          </GridCell>
        ))}
      </div>
    </div>
  );
}
