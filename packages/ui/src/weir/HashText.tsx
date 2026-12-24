'use client';

import { Copy } from 'lucide-react';
import type * as React from 'react';
import { Button } from '../components/button';
import { toast } from '../components/sonner';
import { cn } from '../lib/utils';

type HashTextProps = Omit<React.ComponentProps<'span'>, 'children'> & {
  /** Full hash or identifier. */
  value: string;
  /** Show only the first `chars` characters followed by an ellipsis. Omit to show it all. */
  chars?: number;
  /** Adds a copy button. */
  copyable?: boolean;
  /** What the value is, for the copy button's label ("Copy {label}"). */
  label?: string;
};

/** Truncates the value for display; screen readers and the tooltip get the full value. */
export function shortenHash(value: string, chars?: number): string {
  return chars !== undefined && value.length > chars ? `${value.slice(0, chars)}…` : value;
}

/** Ledger hashes and IDs in Space Mono, 12 px, muted (prototype `.hash`). */
function HashText({
  value,
  chars,
  copyable = false,
  label = 'hash',
  className,
  ...props
}: HashTextProps) {
  const shown = shortenHash(value, chars);
  const truncated = shown !== value;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success('Copied to clipboard', { description: value.length <= 60 ? value : undefined });
    } catch {
      toast.error('Could not copy', { description: 'Your browser blocked clipboard access.' });
    }
  };
  return (
    <span
      data-slot="hash-text"
      className={cn(
        'inline-flex min-w-0 max-w-full items-center gap-1 font-mono text-muted-foreground text-xs',
        className,
      )}
      {...props}
    >
      <span className="truncate" title={truncated ? value : undefined}>
        {truncated ? (
          <>
            <span aria-hidden="true">{shown}</span>
            <span className="sr-only">{value}</span>
          </>
        ) : (
          value
        )}
      </span>
      {copyable && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Copy ${label}`}
          title={`Copy ${label}`}
          onClick={copy}
          className="size-6 text-muted-foreground"
        >
          <Copy aria-hidden="true" className="size-3.5" />
        </Button>
      )}
    </span>
  );
}

export { HashText, type HashTextProps };
