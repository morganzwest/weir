import type * as React from 'react';
import { cn } from '../lib/utils';

/** Shared field styles for Input, Textarea and SelectTrigger (prototype: 36 px, `--input` border). */
const fieldClasses =
  'w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm shadow-xs outline-none transition-[color,box-shadow,border-color] placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger aria-invalid:focus-visible:ring-danger dark:bg-input/25 dark:shadow-none';

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        fieldClasses,
        'h-9 py-1 file:inline-flex file:h-7 file:border-0 file:bg-transparent file:font-medium file:text-foreground file:text-sm pointer-coarse:h-11',
        className,
      )}
      {...props}
    />
  );
}

export { fieldClasses, Input };
