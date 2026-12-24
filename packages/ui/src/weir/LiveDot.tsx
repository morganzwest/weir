import type * as React from 'react';
import { cn } from '../lib/utils';

type LiveDotProps = Omit<React.ComponentProps<'span'>, 'children'> & {
  /** Live (Lime on dark, Olive on light, pulsing) or paused (muted, still). */
  live: boolean;
  /** Word next to the dot. Defaults to "Live" or "Paused". */
  label?: string;
  /** Show the word; when false it is kept for screen readers only. */
  showLabel?: boolean;
};

/**
 * Live stream indicator (prototype `.live-pill .dot`): 8 px dot pulsing at 1.6 s while live. The
 * pulse stops under prefers-reduced-motion; the word always says the state.
 */
function LiveDot({ live, label, showLabel = true, className, ...props }: LiveDotProps) {
  const word = label ?? (live ? 'Live' : 'Paused');
  return (
    <span
      data-slot="live-dot"
      data-live={live}
      className={cn('inline-flex items-center gap-1.5 text-[12.5px]', className)}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-block size-2 flex-none rounded-full',
          live ? 'animate-live-pulse bg-live' : 'bg-muted-foreground',
        )}
      />
      <span className={showLabel ? undefined : 'sr-only'}>{word}</span>
    </span>
  );
}

export { LiveDot, type LiveDotProps };
