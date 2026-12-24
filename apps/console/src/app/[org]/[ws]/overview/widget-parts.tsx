// Small building blocks of the Overview widgets (D-312): the widget card, a sparkline, labelled
// horizontal bars and a quiet empty note. Server-safe (no hooks).

import { Button, Card, CardAction, CardContent, CardHeader, CardTitle, cn } from '@weir/ui';
import type { LucideIcon } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { barWidth } from '../../../../lib/overview/dashboard';

/** Column spans on the 12-column grid: full width below `lg` (literal classes for Tailwind). */
const SPAN: Readonly<Record<number, string>> = {
  3: 'lg:col-span-3',
  4: 'lg:col-span-4',
  5: 'lg:col-span-5',
  6: 'lg:col-span-6',
  7: 'lg:col-span-7',
  8: 'lg:col-span-8',
  9: 'lg:col-span-9',
  10: 'lg:col-span-10',
  11: 'lg:col-span-11',
  12: 'lg:col-span-12',
};

export type Span = number;

/** The grid cell a packed widget sits in (its width comes from packSpans). */
export function GridCell({ span, children }: { span: number; children: ReactNode }) {
  return <div className={cn('col-span-12 flex min-w-0', SPAN[span])}>{children}</div>;
}

export function WidgetCard({
  id,
  title,
  caption,
  action,
  span,
  className,
  children,
}: {
  id: string;
  title: string;
  /** The muted words beside the title (`Today, hourly`). */
  caption?: ReactNode;
  /** A link at the top right (`All runs`). */
  action?: { href: string; label: string };
  span: Span;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card
      data-widget={id}
      className={cn('col-span-12 min-w-0 flex-1 gap-0', SPAN[span], className)}
      aria-labelledby={`widget-${id}`}
      role="region"
    >
      <CardHeader className="flex-nowrap pb-0">
        <CardTitle className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <h2 id={`widget-${id}`}>{title}</h2>
          {caption ? (
            <span className="font-normal text-[12.5px] text-muted-foreground">{caption}</span>
          ) : null}
        </CardTitle>
        {action ? (
          <CardAction className="flex-none self-start">
            <Button variant="ghost" size="sm" asChild>
              <Link href={action.href}>{action.label}</Link>
            </Button>
          </CardAction>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col pt-3">{children}</CardContent>
    </Card>
  );
}

/** A decorative trend line (the card's words carry the numbers). */
export function Sparkline({
  values,
  className,
}: {
  values: readonly (number | null)[];
  className?: string;
}) {
  const points = values
    .map((v, i) => ({ i, v }))
    .filter((p): p is { i: number; v: number } => p.v !== null);
  if (points.length < 2) {
    return <div aria-hidden="true" className={cn('h-7 border-current/30 border-b', className)} />;
  }
  const max = Math.max(...points.map((p) => p.v));
  const min = Math.min(0, ...points.map((p) => p.v));
  const span = max - min || 1;
  const last = Math.max(1, values.length - 1);
  const d = points
    .map((p) => `${((p.i / last) * 100).toFixed(2)},${(26 - ((p.v - min) / span) * 24).toFixed(2)}`)
    .join(' ');
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 100 28"
      preserveAspectRatio="none"
      className={cn('h-7 w-full overflow-visible', className)}
    >
      <polyline
        points={d}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface BarRow {
  key: string;
  label: ReactNode;
  value: number;
  /** Shown instead of the value (`6,383 · 37 blocked`). */
  valueText?: ReactNode;
  /** Bar colour class (`bg-agent`). */
  tone?: string | undefined;
  /** Label colour, for rows that are themselves a status (with an icon). */
  labelClassName?: string | undefined;
}

/** Labelled horizontal bars as a list: the numbers are text, the bars decoration. */
export function BarList({
  rows,
  label,
  max,
  labelWidth = 'w-24',
}: {
  rows: readonly BarRow[];
  label: string;
  max?: number;
  labelWidth?: string;
}) {
  const top = max ?? Math.max(0, ...rows.map((r) => r.value));
  return (
    <ul aria-label={label} className="flex flex-col gap-1.5 text-[13px]">
      {rows.map((row) => (
        <li key={row.key} className="flex items-center gap-3">
          <span className={cn('flex-none truncate', labelWidth, row.labelClassName)}>
            {row.label}
          </span>
          <span aria-hidden="true" className="h-2.5 min-w-0 flex-1 rounded-sm bg-muted">
            <span
              className={cn('block h-full rounded-sm', row.tone ?? 'bg-muted-foreground')}
              style={{ width: `${barWidth(row.value, top)}%` }}
            />
          </span>
          <span className="flex-none text-right tabular-nums">
            {row.valueText ?? row.value.toLocaleString('en-GB')}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A quiet empty state inside a widget. */
export function EmptyNote({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
  action?: { href: string; label: string };
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 py-6 text-center">
      <Icon aria-hidden="true" className="mb-1 size-5 text-muted-foreground" />
      <p className="font-semibold text-[14px]">{title}</p>
      <p className="max-w-[320px] text-[13px] text-muted-foreground">{children}</p>
      {action ? (
        <Button variant="outline" size="sm" className="mt-2" asChild>
          <Link href={action.href}>{action.label}</Link>
        </Button>
      ) : null}
    </div>
  );
}
