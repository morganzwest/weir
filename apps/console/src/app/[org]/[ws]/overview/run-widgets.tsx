'use client';

// Overview widgets about runs (D-312): flow health (failing first), recent runs, the event funnel
// and the 7 x 24 heat strip. Live lists flash new rows once and hold still under the pointer.

import type { OverviewEvents, OverviewFlowHealth, OverviewHeat, OverviewWork } from '@weir/core';
import {
  cn,
  StatusBadge,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@weir/ui';
import { Bot, Grid3x3, Play, Workflow } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { formatRate, formatSeconds, sourceLabel } from '../../../../lib/overview/dashboard';
import { formatAgoShort } from '../../../../lib/overview/format';
import { formatDuration, formatInteger, runDurationMs } from '../../../../lib/runs/format';
import { useNow } from '../../../../lib/runs/use-now';
import { BarList, EmptyNote, WidgetCard } from './widget-parts';

/** IDs that arrived after the first render, so their rows flash once. */
export function useFresh(ids: readonly string[]): (id: string) => boolean {
  const seen = useRef<Set<string> | null>(null);
  const known = seen.current;
  useEffect(() => {
    seen.current = new Set(ids);
  }, [ids]);
  return (id) => known !== null && !known.has(id);
}

/**
 * Holds `value` while the pointer or focus is inside, so rows never move under the pointer; the
 * latest value shows as soon as it leaves.
 */
export function useHeldWhileInside<T>(value: T) {
  const [inside, setInside] = useState(false);
  const held = useRef(value);
  if (!inside) held.current = value;
  return {
    value: held.current,
    handlers: {
      onPointerEnter: () => setInside(true),
      onPointerLeave: () => setInside(false),
      onFocus: () => setInside(true),
      onBlur: (e: React.FocusEvent<HTMLElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setInside(false);
      },
    },
  };
}

const FLOW_STATUS: Record<
  OverviewFlowHealth['status'],
  (flow: OverviewFlowHealth) => { status: string; label: string }
> = {
  failing: () => ({ status: 'failed', label: 'Failing' }),
  waiting: (f) => ({ status: 'waiting', label: `${f.waiting} waiting` }),
  healthy: () => ({ status: 'completed', label: 'Healthy' }),
  idle: () => ({ status: 'skipped', label: 'No runs' }),
};

export function FlowHealthWidget({
  base,
  flows,
  rangeName,
}: {
  base: string;
  flows: OverviewFlowHealth[];
  rangeName: string;
}) {
  return (
    <WidgetCard
      id="flowHealth"
      title="Flow health"
      caption={`${rangeName}, failing first`}
      action={{ href: `${base}/flows`, label: 'All flows' }}
      span={7}
    >
      {flows.length === 0 ? (
        <EmptyNote
          icon={Workflow}
          title="No published flows"
          action={{ href: `${base}/flows`, label: 'Open flows' }}
        >
          Publish a flow and its runs, success rate and slowest step show here.
        </EmptyNote>
      ) : (
        <Table aria-label="Flow health">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-full">Flow</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="hidden text-right sm:table-cell">Runs</TableHead>
              <TableHead className="text-right">Success</TableHead>
              <TableHead className="hidden text-right sm:table-cell">p95</TableHead>
              <TableHead className="hidden xl:table-cell">Failing step</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {flows.map((flow) => {
              const badge = FLOW_STATUS[flow.status](flow);
              const low = flow.successRate !== null && flow.successRate < 0.95;
              return (
                <TableRow key={flow.id} data-flow-id={flow.id}>
                  <TableCell className="w-full max-w-0">
                    <Link
                      href={`${base}/flows/${encodeURIComponent(flow.id)}`}
                      className="block truncate rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {flow.name}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={badge.status} label={badge.label} />
                  </TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">
                    {formatInteger(flow.runs)}
                  </TableCell>
                  <TableCell
                    className={cn('text-right tabular-nums', low && 'font-medium text-danger')}
                  >
                    {formatRate(flow.successRate, 0)}
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right tabular-nums sm:table-cell">
                    {formatSeconds(flow.p95Ms)}
                  </TableCell>
                  <TableCell className="hidden max-w-[220px] xl:table-cell">
                    {flow.failingStep ? (
                      <span
                        className="block truncate text-danger"
                        title={`${flow.failingStep.name}: ${flow.failingStep.error}`}
                      >
                        {flow.failingStep.name}
                        {flow.failingStep.error ? `: ${flow.failingStep.error}` : ''}
                      </span>
                    ) : (
                      <span className="text-muted-foreground">None</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </WidgetCard>
  );
}

type RecentRun = OverviewWork['recentRuns'][number];

/** Duration and When cells with their own clock: 1 s while running, 30 s while waiting. */
function RunTimes({ run }: { run: RecentRun }) {
  const now = useNow(
    run.status === 'running' || run.status === 'waiting',
    run.status === 'running' ? 1_000 : 30_000,
  );
  return (
    <>
      <TableCell className="hidden whitespace-nowrap text-right tabular-nums sm:table-cell">
        <span suppressHydrationWarning>{formatDuration(runDurationMs(run, now))}</span>
      </TableCell>
      <TableCell className="whitespace-nowrap text-right text-muted-foreground">
        <time dateTime={run.createdAt} suppressHydrationWarning>
          {formatAgoShort(run.createdAt, now)}
        </time>
      </TableCell>
    </>
  );
}

export function RecentRunsWidget({
  base,
  runs: liveRuns,
  sources,
}: {
  base: string;
  runs: OverviewWork['recentRuns'];
  sources: OverviewWork['recentSources'];
}) {
  const router = useRouter();
  const { value: runs, handlers } = useHeldWhileInside(liveRuns);
  const fresh = useFresh(runs.map((r) => r.id));
  return (
    <WidgetCard
      id="recentRuns"
      title="Recent runs"
      caption="Newest first"
      action={{ href: `${base}/runs`, label: 'All runs' }}
      span={5}
    >
      {runs.length === 0 ? (
        <EmptyNote icon={Play} title="No runs yet">
          Runs appear when an event triggers a published flow.
        </EmptyNote>
      ) : (
        <div {...handlers}>
          <Table aria-label="Recent runs">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Status</TableHead>
                <TableHead className="w-full">Flow</TableHead>
                <TableHead className="hidden md:table-cell">Started by</TableHead>
                <TableHead className="hidden text-right sm:table-cell">Duration</TableHead>
                <TableHead className="text-right">When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((run) => {
                const href = `${base}/runs/${encodeURIComponent(run.id)}`;
                const source = sources[run.id];
                return (
                  <TableRow
                    key={run.id}
                    data-run-id={run.id}
                    className={cn(
                      'cursor-pointer',
                      run.status === 'failed' && 'bg-danger-bg/50',
                      fresh(run.id) && 'animate-flash motion-reduce:animate-none',
                    )}
                    onClick={() => router.push(href)}
                  >
                    <TableCell>
                      <StatusBadge status={run.status} />
                    </TableCell>
                    <TableCell className="w-full max-w-0">
                      <Link
                        href={href}
                        onClick={(e) => e.stopPropagation()}
                        className="block truncate rounded-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        {run.flowName}
                        {run.test ? <span className="text-muted-foreground"> (test)</span> : null}
                      </Link>
                    </TableCell>
                    <TableCell className="hidden max-w-[160px] md:table-cell">
                      <span
                        className={cn(
                          'block truncate',
                          source?.kind === 'agent' ? 'text-agent' : 'text-muted-foreground',
                        )}
                      >
                        {source ? source.label || sourceLabel(source.kind) : '–'}
                      </span>
                    </TableCell>
                    <RunTimes run={run} />
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </WidgetCard>
  );
}

export function FunnelWidget({
  events,
  runs,
  rangeName,
}: {
  events: OverviewEvents;
  runs: { runs: number; succeeded: number };
  rangeName: string;
}) {
  const share = (n: number, of: number) => (of === 0 ? '' : ` · ${Math.round((n / of) * 100)}%`);
  return (
    <WidgetCard id="funnel" title="Event funnel" caption={rangeName} span={6}>
      {events.received === 0 && runs.runs === 0 ? (
        <EmptyNote icon={Bot} title="Nothing came in yet">
          Events enter the gateway from agents, webhooks, schedules and the API.
        </EmptyNote>
      ) : (
        <BarList
          label="Event funnel"
          labelWidth="w-32"
          max={Math.max(events.received, runs.runs)}
          rows={[
            { key: 'received', label: 'Events received', value: events.received },
            {
              key: 'passed',
              label: 'Passed gateway',
              value: events.accepted,
              valueText: `${formatInteger(events.accepted)}${events.blocked > 0 ? ` · ${formatInteger(events.blocked)} blocked` : ''}`,
            },
            {
              key: 'runs',
              label: 'Runs started',
              value: runs.runs,
              valueText: `${formatInteger(runs.runs)}${share(runs.runs, events.accepted)}`,
            },
            {
              key: 'succeeded',
              label: 'Succeeded',
              value: runs.succeeded,
              tone: 'bg-success',
              valueText: `${formatInteger(runs.succeeded)}${share(runs.succeeded, runs.runs)}`,
            },
          ]}
        />
      )}
    </WidgetCard>
  );
}

const HEAT_STEPS = ['bg-muted', 'bg-success/25', 'bg-success/45', 'bg-success/70', 'bg-success'];

export function HeatWidget({ heat }: { heat: OverviewHeat }) {
  const max = Math.max(0, ...heat.counts.flat());
  const total = heat.counts.flat().reduce((n, c) => n + c, 0);
  let busy = { day: 0, hour: 0, n: 0 };
  heat.counts.forEach((row, day) => {
    row.forEach((n, hour) => {
      if (n > busy.n) busy = { day, hour, n };
    });
  });
  const step = (n: number) =>
    n === 0 || max === 0 ? 0 : Math.min(4, Math.max(1, Math.ceil((n / max) * 4)));
  const label =
    total === 0
      ? 'Runs per hour over the last 7 days: no runs.'
      : `Runs per hour over the last 7 days: ${total} runs. Busiest ${heat.days[busy.day]} at ${String(busy.hour).padStart(2, '0')}:00 with ${busy.n}.`;
  return (
    <WidgetCard id="heat" title="Runs per hour" caption="Last 7 days" span={6}>
      {total === 0 ? (
        <EmptyNote icon={Grid3x3} title="No runs this week">
          The busiest hours show here once flows run.
        </EmptyNote>
      ) : (
        <div role="img" aria-label={label} className="flex flex-col gap-1">
          {heat.counts.map((row, day) => (
            <div key={heat.days[day] ?? day} className="flex items-center gap-2">
              <span className="w-10 flex-none text-[11px] text-muted-foreground">
                {heat.days[day]}
              </span>
              <div className="grid flex-1 grid-cols-24 gap-[2px]">
                {row.map((n, hour) => (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: fixed 24-hour grid
                    key={hour}
                    className={cn('h-3.5 rounded-[2px]', HEAT_STEPS[step(n)])}
                  />
                ))}
              </div>
            </div>
          ))}
          <div className="mt-1 flex items-center justify-between pl-12 text-[11px] text-muted-foreground">
            <span>00:00</span>
            <span className="max-sm:hidden">06:00</span>
            <span>12:00</span>
            <span className="max-sm:hidden">18:00</span>
            <span className="flex items-center gap-1">
              Fewer
              {HEAT_STEPS.slice(1).map((c) => (
                <span key={c} className={cn('size-2.5 rounded-[2px]', c)} />
              ))}
              More
            </span>
          </div>
        </div>
      )}
    </WidgetCard>
  );
}
