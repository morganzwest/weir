import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type * as React from 'react';
import { cn } from '../lib/utils';

/**
 * Prototype `.badge`: 12 px / 20 px line, 12 px icons; a full pill as in the Weir console mockup
 * (D-206). Tones map to the Weir token pairs (`--success` on `--success-bg`, …); `approval` is
 * Ember, for approvals waiting on a person. Use `StatusBadge` for statuses so icon and word come
 * from the status map.
 */
const badgeVariants = cva(
  'inline-flex w-fit shrink-0 items-center gap-1 overflow-hidden whitespace-nowrap rounded-full border border-transparent px-2 py-px font-medium text-xs leading-5 [&>svg]:pointer-events-none [&>svg]:size-3 [a&]:outline-none [a&]:focus-visible:ring-2 [a&]:focus-visible:ring-ring [a&]:focus-visible:ring-offset-2',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground',
        secondary: 'bg-secondary text-secondary-foreground',
        outline: 'border-border text-foreground',
        destructive: 'bg-destructive text-white',
        success: 'bg-success-bg text-success',
        warning: 'bg-warning-bg text-warning',
        danger: 'bg-danger-bg text-danger',
        info: 'bg-info-bg text-info',
        approval: 'bg-approval-bg text-approval',
        agent: 'bg-agent-bg text-agent',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

type BadgeProps = React.ComponentProps<'span'> &
  VariantProps<typeof badgeVariants> & { asChild?: boolean };

function Badge({ className, variant, asChild = false, ...props }: BadgeProps) {
  const Comp = asChild ? Slot.Root : 'span';
  return (
    <Comp data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, type BadgeProps, badgeVariants };
