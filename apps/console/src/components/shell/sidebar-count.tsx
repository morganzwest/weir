// The count pill after a page in the side panel (D-135, D-354): solid Ember for queues a person
// must act on (Approvals, Hand-offs; D-206), soft and outlined for Runs. `99+` above 99, the full
// number for screen readers, nothing at 0.

import { cn } from '@weir/ui';

const numbers = new Intl.NumberFormat('en-GB');

/** `3`, or `99+` above 99 (a pill has room for three characters). */
function badgeCount(n: number): string {
  return n > 99 ? '99+' : numbers.format(n);
}

export function SidebarCount({
  count,
  srLabel,
  tone,
  ...data
}: {
  count: number;
  /** Read after the number: "pending", "active". */
  srLabel: string;
  tone: 'solid' | 'soft';
} & Record<`data-${string}`, boolean | string>) {
  if (count <= 0) return null;
  return (
    <span
      {...data}
      className={cn(
        'ml-auto inline-flex h-5 min-w-5 flex-none items-center justify-center rounded-full px-1.5 font-medium text-[11px] tabular-nums',
        tone === 'solid'
          ? 'bg-ember text-ember-foreground'
          : 'border border-input/60 bg-background text-muted-foreground',
      )}
    >
      <span aria-hidden="true">{badgeCount(count)}</span>
      <span className="sr-only">
        ({numbers.format(count)} {srLabel})
      </span>
    </span>
  );
}
