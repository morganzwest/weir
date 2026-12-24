'use client';

// Settings > Billing and usage, Model spend (SPEC FR-47, FR-102, FR-120, D-283): spend per
// workspace (or per agent within one) by day over 30 or 90 days, agent turns against flow agent
// steps, top agents, and cost by provider and model. Amounts are pounds; days are calendar days in
// the organisation's time zone. Every chart has a legend and a "Show as a table" view, so nothing
// depends on colour alone.

import type { SpendDashboard } from '@weir/core';
import { SPEND_RANGES } from '@weir/schemas';
import {
  Badge,
  Bar,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CartesianGrid,
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ComposedChart,
  cn,
  EmptyState,
  Line,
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
  XAxis,
  YAxis,
} from '@weir/ui';
import { Wallet } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { memo, type ReactNode, useId, useState } from 'react';
import { usageProviderLabel } from '../../../../../lib/agents/decision-agents';
import {
  countLabel,
  dayLabel,
  dayTick,
  microToPounds,
  poundsLabel,
  poundsTick,
  spendViewHref,
} from '../../../../../lib/settings/spend';

export interface SpendSectionProps {
  dashboard: SpendDashboard;
  /** `/{org}/{ws}/settings/billing`. */
  base: string;
}

/** Named series take the four hues that pass the colour checks; "Other" is grey (D-283). */
const SERIES_COLOURS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-5)'];
const OTHER_COLOUR = 'var(--chart-4)';
const ALL = 'all';

const pounds = (value: number) =>
  new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP' }).format(value);

/** D-309: Jev's usage is labelled `Jev (TypeSafe)`. */
const providerLabel = usageProviderLabel;

export function SpendSection({ dashboard, base }: SpendSectionProps) {
  const router = useRouter();
  const ids = useId();
  const { totals } = dashboard;
  const empty = totals.costMicroPence === 0 && totals.turns.calls + totals.steps.calls === 0;
  const scope = dashboard.workspaceId
    ? (dashboard.workspaces.find((w) => w.id === dashboard.workspaceId)?.name ?? 'This workspace')
    : 'All workspaces';
  const meters = [
    { label: 'Total spend', value: poundsLabel(totals.costMicroPence), note: scope },
    {
      label: 'Agent turns',
      value: poundsLabel(totals.turns.costMicroPence),
      note: `${countLabel(totals.turns.calls)} ${totals.turns.calls === 1 ? 'turn' : 'turns'}`,
    },
    {
      label: 'Flow agent steps',
      value: poundsLabel(totals.steps.costMicroPence),
      note: `${countLabel(totals.steps.calls)} ${totals.steps.calls === 1 ? 'step' : 'steps'}`,
    },
    {
      label: 'Tokens',
      value: countLabel(totals.tokensIn + totals.tokensOut),
      note: `${countLabel(totals.tokensIn)} in, ${countLabel(totals.tokensOut)} out`,
    },
  ];

  return (
    <Card id="spend">
      <CardHeader className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle>
            <h2>Model spend</h2>
          </CardTitle>
          <CardDescription>
            What agent conversations and flow agent steps cost on your providers’ keys, by day in{' '}
            {dashboard.timeZone.replaceAll('_', ' ')}. Test runs and the Playground are included, as
            in daily budgets.
          </CardDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <nav aria-label="Spend period" className="inline-flex rounded-[10px] border p-0.5">
            {SPEND_RANGES.map((days) => {
              const current = dashboard.days === days;
              return (
                <Link
                  key={days}
                  href={spendViewHref(base, { days, workspaceId: dashboard.workspaceId })}
                  scroll={false}
                  aria-current={current ? 'page' : undefined}
                  className={cn(
                    'rounded-[8px] px-2.5 py-1 font-medium text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    current
                      ? 'bg-secondary text-secondary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {days} days
                </Link>
              );
            })}
          </nav>
          <Select
            value={dashboard.workspaceId ?? ALL}
            onValueChange={(value) =>
              router.push(
                spendViewHref(base, {
                  days: dashboard.days,
                  workspaceId: value === ALL ? null : value,
                }),
                { scroll: false },
              )
            }
          >
            <SelectTrigger size="sm" className="w-[200px]" aria-label="Workspace">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All workspaces</SelectItem>
              {dashboard.workspaces.map((w) => (
                <SelectItem key={w.id} value={w.id}>
                  {w.archived ? `${w.name} (archived)` : w.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="grid gap-6">
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {meters.map((meter) => (
            <div key={meter.label} className="rounded-lg border p-3">
              <dt className="text-muted-foreground text-xs">{meter.label}</dt>
              <dd className="font-semibold text-lg tabular-nums">{meter.value}</dd>
              <dd className="truncate text-muted-foreground text-xs">{meter.note}</dd>
            </div>
          ))}
        </dl>
        {empty ? (
          <EmptyState
            icon={Wallet}
            title="No model spend in this period"
            description="Spend appears here when agents answer conversations or run as steps in flows."
          />
        ) : (
          <>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
              <ChartPanel
                id={`${ids}-daily`}
                title="Spend by day"
                description={
                  dashboard.seriesBy === 'workspace'
                    ? 'Split by workspace.'
                    : `Split by agent in ${scope}.`
                }
                legend={dashboard.series.map((s, i) => ({
                  label: s.label,
                  colour: s.other ? OTHER_COLOUR : (SERIES_COLOURS[i] ?? OTHER_COLOUR),
                }))}
                chart={<DailyChart dashboard={dashboard} />}
                table={<DailyTable dashboard={dashboard} />}
              />
              <ChartPanel
                id={`${ids}-sources`}
                title="Agent turns and flow agent steps"
                description="Spend of conversation turns against agent steps in flows."
                legend={[
                  { label: 'Agent turns', colour: 'var(--chart-2)' },
                  { label: 'Flow agent steps', colour: 'var(--chart-1)' },
                ]}
                chart={<SourcesChart dashboard={dashboard} />}
                table={<SourcesTable dashboard={dashboard} />}
              />
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-2">
              <TopAgents dashboard={dashboard} />
              <Models dashboard={dashboard} />
            </div>
            {dashboard.workspaceId === null && dashboard.byWorkspace.length > 1 ? (
              <ByWorkspace dashboard={dashboard} />
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

/** A chart with its legend above and a "Show as a table" view. */
function ChartPanel({
  id,
  title,
  description,
  legend,
  chart,
  table,
}: {
  id: string;
  title: string;
  description: string;
  legend: { label: string; colour: string }[];
  chart: ReactNode;
  table: ReactNode;
}) {
  const [asTable, setAsTable] = useState(false);
  return (
    <section aria-labelledby={`${id}-title`} className="grid min-w-0 content-start gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id={`${id}-title`} className="font-medium text-sm">
            {title}
          </h3>
          <p className="text-muted-foreground text-xs">{description}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={asTable}
          aria-controls={`${id}-view`}
          onClick={() => setAsTable((v) => !v)}
        >
          {asTable ? 'Show as a chart' : 'Show as a table'}
        </Button>
      </div>
      {legend.length > 1 ? (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label={`${title} legend`}>
          {legend.map((item) => (
            <li key={item.label} className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="size-2.5 flex-none rounded-[2px]"
                style={{ background: item.colour }}
              />
              {item.label}
            </li>
          ))}
        </ul>
      ) : null}
      <div id={`${id}-view`}>{asTable ? table : chart}</div>
    </section>
  );
}

function ticksFor(days: number): number {
  return days > 31 ? 14 : 6;
}

const DailyChart = memo(function DailyChart({ dashboard }: { dashboard: SpendDashboard }) {
  const config: ChartConfig = Object.fromEntries(
    dashboard.series.map((s, i) => [
      s.key,
      { label: s.label, color: s.other ? OTHER_COLOUR : (SERIES_COLOURS[i] ?? OTHER_COLOUR) },
    ]),
  );
  const data = dashboard.daily.map((d) => ({
    day: d.day,
    ...Object.fromEntries(dashboard.series.map((s, i) => [s.key, microToPounds(d.series[i] ?? 0)])),
  }));
  const top = dashboard.series.at(-1)?.key;
  return (
    <div
      role="img"
      aria-label={`Spend by day from ${dayLabel(dashboard.from)} to ${dayLabel(dashboard.to)}, ${poundsLabel(dashboard.totals.costMicroPence)} in total. Show as a table for the figures.`}
    >
      <ChartContainer config={config} className="aspect-auto h-[240px] w-full">
        <ComposedChart
          data={data}
          margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
          accessibilityLayer={false}
        >
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis
            dataKey="day"
            tickFormatter={(value: string) => dayTick(value)}
            interval={ticksFor(dashboard.days)}
            tickLine={false}
            axisLine={false}
          />
          <YAxis
            tickFormatter={(value: number) => poundsTick(value)}
            tickLine={false}
            axisLine={false}
            width={52}
          />
          <ChartTooltip
            cursor
            content={
              <ChartTooltipContent
                labelFormatter={(label) => dayLabel(String(label))}
                valueFormatter={pounds}
              />
            }
          />
          {dashboard.series.map((s) => (
            <Bar
              key={s.key}
              dataKey={s.key}
              stackId="spend"
              fill={`var(--color-${s.key})`}
              stroke="var(--card)"
              strokeWidth={1}
              maxBarSize={18}
              radius={s.key === top ? [4, 4, 0, 0] : 0}
              isAnimationActive={false}
            />
          ))}
        </ComposedChart>
      </ChartContainer>
    </div>
  );
});

const sourcesConfig = {
  turns: { label: 'Agent turns', color: 'var(--chart-2)' },
  steps: { label: 'Flow agent steps', color: 'var(--chart-1)' },
} satisfies ChartConfig;

const SourcesChart = memo(function SourcesChart({ dashboard }: { dashboard: SpendDashboard }) {
  const data = dashboard.daily.map((d) => ({
    day: d.day,
    turns: microToPounds(d.turnsMicroPence),
    steps: microToPounds(d.stepsMicroPence),
  }));
  return (
    <div
      role="img"
      aria-label={`Agent turns ${poundsLabel(dashboard.totals.turns.costMicroPence)} and flow agent steps ${poundsLabel(dashboard.totals.steps.costMicroPence)} by day. Show as a table for the figures.`}
    >
      <ChartContainer config={sourcesConfig} className="aspect-auto h-[240px] w-full">
        <ComposedChart
          data={data}
          margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
          accessibilityLayer={false}
        >
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis
            dataKey="day"
            tickFormatter={(value: string) => dayTick(value)}
            interval={ticksFor(dashboard.days)}
            tickLine={false}
            axisLine={false}
          />
          <YAxis
            tickFormatter={(value: number) => poundsTick(value)}
            tickLine={false}
            axisLine={false}
            width={52}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent
                labelFormatter={(label) => dayLabel(String(label))}
                valueFormatter={pounds}
              />
            }
          />
          {(['turns', 'steps'] as const).map((key) => (
            <Line
              key={key}
              dataKey={key}
              type="monotone"
              stroke={`var(--color-${key})`}
              strokeWidth={2}
              dot={false}
              activeDot={{ r: 4, stroke: 'var(--card)', strokeWidth: 2 }}
              isAnimationActive={false}
            />
          ))}
        </ComposedChart>
      </ChartContainer>
    </div>
  );
});

/** Days with spend only, newest first; a 90-day table of zeros helps nobody. */
function spentDays(dashboard: SpendDashboard) {
  return dashboard.daily.filter((d) => d.costMicroPence > 0).reverse();
}

function ScrollTable({ children, label }: { children: ReactNode; label: string }) {
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable (WCAG 2.1.1).
      tabIndex={0}
      className="max-h-[320px] overflow-auto rounded-lg border outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {children}
    </section>
  );
}

function DailyTable({ dashboard }: { dashboard: SpendDashboard }) {
  const days = spentDays(dashboard);
  if (days.length === 0) return <p className="text-muted-foreground text-sm">No spend.</p>;
  return (
    <ScrollTable label="Spend by day">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Day</TableHead>
            {dashboard.series.map((s) => (
              <TableHead key={s.key} className="text-right">
                {s.label}
              </TableHead>
            ))}
            <TableHead className="text-right">Total</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {days.map((d) => (
            <TableRow key={d.day}>
              <TableCell className="whitespace-nowrap">{dayLabel(d.day)}</TableCell>
              {dashboard.series.map((s, i) => (
                <TableCell key={s.key} className="text-right tabular-nums">
                  {poundsLabel(d.series[i] ?? 0)}
                </TableCell>
              ))}
              <TableCell className="text-right font-medium tabular-nums">
                {poundsLabel(d.costMicroPence)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </ScrollTable>
  );
}

function SourcesTable({ dashboard }: { dashboard: SpendDashboard }) {
  const days = spentDays(dashboard);
  if (days.length === 0) return <p className="text-muted-foreground text-sm">No spend.</p>;
  return (
    <ScrollTable label="Agent turns and flow agent steps by day">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Day</TableHead>
            <TableHead className="text-right">Agent turns</TableHead>
            <TableHead className="text-right">Flow agent steps</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {days.map((d) => (
            <TableRow key={d.day}>
              <TableCell className="whitespace-nowrap">{dayLabel(d.day)}</TableCell>
              <TableCell className="text-right tabular-nums">
                {poundsLabel(d.turnsMicroPence)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {poundsLabel(d.stepsMicroPence)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </ScrollTable>
  );
}

function TopAgents({ dashboard }: { dashboard: SpendDashboard }) {
  return (
    <section aria-labelledby="spend-top-agents" className="grid min-w-0 content-start gap-3">
      <h3 id="spend-top-agents" className="font-medium text-sm">
        Top agents
      </h3>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Agent</TableHead>
              <TableHead className="text-right">Turns</TableHead>
              <TableHead className="text-right">Steps</TableHead>
              <TableHead className="text-right max-sm:hidden">Tokens in</TableHead>
              <TableHead className="text-right max-sm:hidden">Tokens out</TableHead>
              <TableHead className="text-right">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {dashboard.topAgents.map((agent) => (
              <TableRow key={agent.agentId}>
                <TableCell className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium">{agent.name}</span>
                    {agent.deleted ? <Badge variant="secondary">Deleted</Badge> : null}
                  </div>
                  {dashboard.workspaceId === null ? (
                    <div className="text-muted-foreground text-xs">{agent.workspaceName}</div>
                  ) : null}
                </TableCell>
                <TableCell className="text-right tabular-nums">{countLabel(agent.turns)}</TableCell>
                <TableCell className="text-right tabular-nums">{countLabel(agent.steps)}</TableCell>
                <TableCell className="text-right tabular-nums max-sm:hidden">
                  {countLabel(agent.tokensIn)}
                </TableCell>
                <TableCell className="text-right tabular-nums max-sm:hidden">
                  {countLabel(agent.tokensOut)}
                </TableCell>
                <TableCell className="text-right font-medium tabular-nums">
                  {poundsLabel(agent.costMicroPence)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

function Models({ dashboard }: { dashboard: SpendDashboard }) {
  return (
    <section aria-labelledby="spend-models" className="grid min-w-0 content-start gap-3">
      <h3 id="spend-models" className="font-medium text-sm">
        By provider and model
      </h3>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Model</TableHead>
              <TableHead className="text-right">Calls</TableHead>
              <TableHead className="text-right max-sm:hidden">Tokens in</TableHead>
              <TableHead className="text-right max-sm:hidden">Tokens out</TableHead>
              <TableHead className="text-right">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {dashboard.models.map((m) => (
              <TableRow key={`${m.provider}:${m.model}`}>
                <TableCell>
                  <div className="font-mono text-xs">{m.model || 'Unknown model'}</div>
                  <div className="text-muted-foreground text-xs">{providerLabel(m.provider)}</div>
                </TableCell>
                <TableCell className="text-right tabular-nums">{countLabel(m.calls)}</TableCell>
                <TableCell className="text-right tabular-nums max-sm:hidden">
                  {countLabel(m.tokensIn)}
                </TableCell>
                <TableCell className="text-right tabular-nums max-sm:hidden">
                  {countLabel(m.tokensOut)}
                </TableCell>
                <TableCell className="text-right font-medium tabular-nums">
                  {poundsLabel(m.costMicroPence)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

function ByWorkspace({ dashboard }: { dashboard: SpendDashboard }) {
  return (
    <section aria-labelledby="spend-workspaces" className="grid min-w-0 content-start gap-3">
      <h3 id="spend-workspaces" className="font-medium text-sm">
        By workspace
      </h3>
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Workspace</TableHead>
              <TableHead className="text-right">Calls</TableHead>
              <TableHead className="text-right max-sm:hidden">Tokens in</TableHead>
              <TableHead className="text-right max-sm:hidden">Tokens out</TableHead>
              <TableHead className="text-right">Spend</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {dashboard.byWorkspace.map((w) => (
              <TableRow key={w.id}>
                <TableCell className="font-medium">{w.name}</TableCell>
                <TableCell className="text-right tabular-nums">{countLabel(w.calls)}</TableCell>
                <TableCell className="text-right tabular-nums max-sm:hidden">
                  {countLabel(w.tokensIn)}
                </TableCell>
                <TableCell className="text-right tabular-nums max-sm:hidden">
                  {countLabel(w.tokensOut)}
                </TableCell>
                <TableCell className="text-right font-medium tabular-nums">
                  {poundsLabel(w.costMicroPence)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
