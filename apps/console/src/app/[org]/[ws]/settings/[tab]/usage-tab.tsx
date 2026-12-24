'use client';

// Settings > Usage and spend, Usage (T7.9, FR-120, prototype gov-pages §4.5, D-159): this month's
// usage from the nightly count. There are no limits.

import type { MonthlyUsage } from '@weir/core';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@weir/ui';

const number = (n: number) => n.toLocaleString('en-GB');

function storage(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function dateIn(iso: string, timeZone: string, withTime = false): string {
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone }).format(new Date(iso));
  } catch {
    return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(new Date(iso));
  }
}

export function UsageTab({ monthly }: { monthly: MonthlyUsage }) {
  const usage = monthly.usage;
  const meters = [
    { label: 'Events ingested', value: usage ? number(usage.events) : '–' },
    { label: 'Runs', value: usage ? number(usage.runs) : '–' },
    { label: 'Step executions', value: usage ? number(usage.steps) : '–' },
    { label: 'Model tokens', value: usage ? number(usage.tokens) : '–' },
    { label: 'Ledger storage', value: usage ? storage(usage.ledgerBytes) : '–' },
  ];

  return (
    <Card className="max-w-[760px]">
      <CardHeader>
        <div className="min-w-0">
          <CardTitle>
            <h2>Usage this month</h2>
          </CardTitle>
          <CardDescription>
            Resets on the 1st in {monthly.timeZone.replaceAll('_', ' ')}. Your model providers bill
            you for tokens directly, on your own keys.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="grid gap-4">
        <dl className="grid grid-cols-2 gap-3">
          {meters.map((meter) => (
            <div key={meter.label} className="rounded-lg border p-3">
              <dt className="text-muted-foreground text-xs">{meter.label}</dt>
              <dd className="font-semibold text-lg tabular-nums">{meter.value}</dd>
            </div>
          ))}
        </dl>
        <p className="text-muted-foreground text-xs">
          {usage
            ? `Updated ${dateIn(usage.computedAt, monthly.timeZone, true)}. Counted nightly; test traffic is not counted.`
            : 'Usage is counted nightly. Figures appear after the first count.'}
        </p>
      </CardContent>
    </Card>
  );
}
