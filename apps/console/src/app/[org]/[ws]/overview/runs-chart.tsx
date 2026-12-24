'use client';

// The Overview hero chart (D-312, prototype Mixed artboard): runs per bucket stacked by outcome
// (succeeded, failed, in flight), and below it on the same axis the success rate per bucket
// against the 95% target. Memoised on the buckets: the dashboard re-renders for other queries.

import type { OverviewRunBucket } from '@weir/core';
import {
  Bar,
  CartesianGrid,
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ComposedChart,
  Line,
  XAxis,
  YAxis,
} from '@weir/ui';
import { memo } from 'react';
import { formatRate, SUCCESS_TARGET } from '../../../../lib/overview/dashboard';
import { chartMax } from '../../../../lib/overview/format';

const runsConfig = {
  succeeded: { label: 'Succeeded', color: 'var(--success)' },
  failed: { label: 'Failed', color: 'var(--danger)' },
  inFlight: { label: 'Waiting or running', color: 'var(--warning)' },
} satisfies ChartConfig;

const rateConfig = {
  rate: { label: 'Success rate', color: 'var(--foreground)' },
  target: { label: '95% target', color: 'var(--muted-foreground)' },
} satisfies ChartConfig;

const MARGIN = { top: 8, right: 12, bottom: 0, left: -4 };

function summary(buckets: readonly OverviewRunBucket[], nowIndex: number): string {
  const total = buckets.reduce((n, b) => n + b.succeeded + b.failed + b.inFlight + b.cancelled, 0);
  const now = buckets[nowIndex];
  const rate = now?.successRate ?? null;
  return `Runs per ${buckets.length > 7 ? 'hour' : 'day'}: ${total} in all, stacked by outcome. Success rate in the latest period ${formatRate(rate, 0)} against a 95% target.`;
}

export const RunsChart = memo(function RunsChart({
  buckets,
  nowIndex,
}: {
  buckets: OverviewRunBucket[];
  nowIndex: number;
}) {
  const data = buckets.map((b, index) => ({
    index,
    label: b.label,
    succeeded: b.future ? null : b.succeeded,
    failed: b.future ? null : b.failed,
    inFlight: b.future ? null : b.inFlight,
    rate: b.future || b.successRate === null ? null : Math.round(b.successRate * 1000) / 10,
    target: SUCCESS_TARGET * 100,
  }));
  const peak = Math.max(0, ...buckets.map((b) => b.succeeded + b.failed + b.inFlight));
  const max = chartMax(peak);
  const lowest = Math.min(
    85,
    ...data.map((d) => (d.rate === null ? 100 : Math.floor(d.rate / 5) * 5)),
  );
  const tickEvery = buckets.length > 12 ? 3 : 1;
  const ticks = data.filter((d) => d.index % tickEvery === 0).map((d) => d.index);
  const axis = {
    dataKey: 'index',
    type: 'number' as const,
    domain: [-0.5, data.length - 0.5],
    ticks,
    tickFormatter: (i: number) => data[i]?.label ?? '',
    tickLine: false,
    axisLine: false,
  };
  const label = (value: unknown) => data[Number(value)]?.label ?? '';
  return (
    <div role="img" aria-label={summary(buckets, nowIndex)} className="flex flex-col gap-1">
      <ChartContainer config={runsConfig} className="aspect-auto h-[200px] w-full">
        <ComposedChart data={data} margin={MARGIN} accessibilityLayer={false} barCategoryGap="18%">
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis {...axis} />
          <YAxis
            domain={[0, max]}
            ticks={[0, max / 2, max]}
            allowDecimals={false}
            tickLine={false}
            axisLine={false}
            width={44}
          />
          <ChartTooltip
            cursor={false}
            content={<ChartTooltipContent labelFormatter={(l) => label(l)} />}
          />
          <Bar
            dataKey="succeeded"
            stackId="runs"
            fill="var(--color-succeeded)"
            isAnimationActive={false}
          />
          <Bar
            dataKey="failed"
            stackId="runs"
            fill="var(--color-failed)"
            isAnimationActive={false}
          />
          <Bar
            dataKey="inFlight"
            stackId="runs"
            fill="var(--color-inFlight)"
            radius={[2, 2, 0, 0]}
            isAnimationActive={false}
          />
        </ComposedChart>
      </ChartContainer>
      <ChartContainer config={rateConfig} className="aspect-auto h-[90px] w-full">
        <ComposedChart data={data} margin={MARGIN} accessibilityLayer={false}>
          <CartesianGrid vertical={false} strokeDasharray="3 3" />
          <XAxis {...axis} hide />
          <YAxis
            domain={[lowest, 100]}
            ticks={[lowest, 100]}
            tickFormatter={(v: number) => `${v}%`}
            tickLine={false}
            axisLine={false}
            width={44}
          />
          <ChartTooltip
            cursor={false}
            content={
              <ChartTooltipContent
                labelFormatter={(l) => label(l)}
                valueFormatter={(v) => `${v}%`}
              />
            }
          />
          <Line
            dataKey="target"
            stroke="var(--color-target)"
            strokeDasharray="2 3"
            strokeWidth={1}
            dot={false}
            activeDot={false}
            isAnimationActive={false}
          />
          <Line
            dataKey="rate"
            stroke="var(--color-rate)"
            strokeWidth={1.5}
            dot={false}
            connectNulls
            isAnimationActive={false}
          />
        </ComposedChart>
      </ChartContainer>
    </div>
  );
});
