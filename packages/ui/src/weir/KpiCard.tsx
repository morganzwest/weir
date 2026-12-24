import { cva, type VariantProps } from 'class-variance-authority';
import type { LucideIcon } from 'lucide-react';
import type * as React from 'react';
import { Card } from '../components/card';
import { cn } from '../lib/utils';

const kpiVariants = cva('', {
  variants: {
    size: {
      /** Overview KPIs: 26 px value. */
      default: 'px-5 pt-4 pb-5 [--kpi-value:26px]',
      /** Run detail stats: 20 px value, tighter padding. */
      compact: 'px-4 py-3.5 [--kpi-value:20px]',
    },
  },
  defaultVariants: { size: 'default' },
});

/** D-312: an unhealthy KPI tints its card (the word in its description still says why). */
const kpiToneVariants = cva('', {
  variants: {
    tone: {
      default: '',
      danger: 'border-danger/40 bg-danger-bg [&_[data-kpi-value]]:text-danger',
      warning: 'border-warning/40 bg-warning-bg [&_[data-kpi-value]]:text-warning',
      approval: 'border-approval/40 bg-approval-bg [&_[data-kpi-value]]:text-approval',
    },
  },
  defaultVariants: { tone: 'default' },
});

type KpiCardProps = Omit<React.ComponentProps<'div'>, 'children'> &
  VariantProps<typeof kpiVariants> &
  VariantProps<typeof kpiToneVariants> & {
    label: string;
    value: React.ReactNode;
    icon?: LucideIcon;
    /** One line under the value, for example "12 waiting for a person". */
    description?: React.ReactNode;
    /** Makes the whole card a link. */
    href?: string;
    /** Link component for `href` (for example Next.js `Link`); defaults to `<a>`. */
    linkAs?: React.ElementType<{ href: string; className?: string; children?: React.ReactNode }>;
    /** A small chart under the description, for example a sparkline (decorative). */
    chart?: React.ReactNode;
  };

/** Prototype `.card.kpi`: label row with a muted icon, large tabular value, muted description. */
function KpiCard({
  label,
  value,
  icon: Icon,
  description,
  href,
  linkAs: Link = 'a',
  size,
  tone,
  chart,
  className,
  ...props
}: KpiCardProps) {
  const body = (
    <div className={kpiVariants({ size })}>
      <div className="flex items-center justify-between gap-2 font-medium text-[13.5px]">
        <span>{label}</span>
        {Icon && <Icon aria-hidden="true" className="size-4 text-muted-foreground" />}
      </div>
      <div
        data-kpi-value
        className="mt-1.5 font-bold font-heading text-(length:--kpi-value) tabular-nums leading-[1.2] tracking-[-0.03em]"
      >
        {value}
      </div>
      {description != null && (
        <div className="mt-0.5 text-[12.5px] text-muted-foreground">{description}</div>
      )}
      {chart != null && <div className="mt-3">{chart}</div>}
    </div>
  );
  return (
    <Card
      data-slot="kpi-card"
      data-tone={tone ?? 'default'}
      className={cn('relative', kpiToneVariants({ tone }), className)}
      {...props}
    >
      {href ? (
        <Link
          href={href}
          className="block rounded-xl text-inherit no-underline outline-none transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          {body}
        </Link>
      ) : (
        body
      )}
    </Card>
  );
}

export { KpiCard, type KpiCardProps, kpiToneVariants };
