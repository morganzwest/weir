import { cn } from '@weir/ui';
import type * as React from 'react';

/** Keyboard key chip (prototype `.kbd`): Space Mono 11 px, muted, bordered. */
export function Kbd({ className, ...props }: React.ComponentProps<'kbd'>) {
  return (
    <kbd
      className={cn(
        'inline-block rounded-[4px] border bg-muted px-[5px] font-mono text-[11px] text-muted-foreground leading-[18px]',
        className,
      )}
      {...props}
    />
  );
}
