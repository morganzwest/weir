import type * as React from 'react';
import { cn } from '../lib/utils';

/** Loading placeholder shaped like the content (CONVENTIONS §10.2: never spinners for pages). */
function Skeleton({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden="true"
      className={cn('animate-live-pulse rounded-md bg-muted', className)}
      {...props}
    />
  );
}

export { Skeleton };
