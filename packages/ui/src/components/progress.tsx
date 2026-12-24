'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import { Progress as ProgressPrimitive } from 'radix-ui';
import type * as React from 'react';
import { cn } from '../lib/utils';

/** Prototype `.progress`: 8 px pill track; warning and danger indicators for budgets and quotas. */
const progressIndicatorVariants = cva(
  'h-full w-full flex-1 rounded-full transition-transform duration-400',
  {
    variants: {
      variant: {
        default: 'bg-primary',
        warning: 'bg-warning',
        danger: 'bg-destructive',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

/**
 * Clamps a percentage to 0..100. Radix rejects a value above `max` (it logs an error and renders
 * an indeterminate bar), and the indicator would slide out of its track; usage and budget figures
 * routinely run past 100 %. `null` / `undefined` stay indeterminate; a non-finite number is 0.
 */
function clampProgress(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

/** `value` is a percentage (0..100); out-of-range values are clamped. */
function Progress({
  className,
  value,
  variant,
  ...props
}: Omit<React.ComponentProps<typeof ProgressPrimitive.Root>, 'max'> &
  VariantProps<typeof progressIndicatorVariants>) {
  const percent = clampProgress(value);
  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      {...props}
      value={percent}
      max={100}
      className={cn('relative h-2 w-full overflow-hidden rounded-full bg-muted', className)}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={progressIndicatorVariants({ variant })}
        style={{ transform: `translateX(-${100 - (percent ?? 0)}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

export { Progress };
