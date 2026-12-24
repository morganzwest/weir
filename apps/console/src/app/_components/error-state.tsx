'use client';

// What an error boundary shows (shell polish): the empty-state look with "Try again" (Next's
// reset()) and "Go to overview". Only the error's digest is shown, as a reference for support; the
// message never is, because it can carry personal data (CLAUDE.md rule 8).

import { Button } from '@weir/ui';
import { TriangleAlert } from 'lucide-react';
import Link from 'next/link';

const ERROR_COPY = {
  title: 'Something went wrong',
  description: 'This page could not be loaded. Try again, or go back to the overview.',
  retry: 'Try again',
  home: 'Go to overview',
} as const;

export function ErrorState({
  digest,
  reset,
  overviewHref,
  className,
}: {
  digest: string | undefined;
  reset: () => void;
  overviewHref: string;
  className?: string;
}) {
  return (
    <div
      role="alert"
      data-error-state
      className={
        className ??
        'flex flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center'
      }
    >
      <TriangleAlert aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
      <h1 className="font-semibold text-[15px] tracking-[-0.02em]">{ERROR_COPY.title}</h1>
      <p className="max-w-[380px] text-[13.5px] text-muted-foreground">{ERROR_COPY.description}</p>
      {digest ? (
        <p className="text-muted-foreground text-xs">
          Reference <code className="font-mono">{digest}</code>
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
        <Button onClick={reset}>{ERROR_COPY.retry}</Button>
        <Button variant="outline" asChild>
          {/* No prefetch: nothing to warm up for a page that may be failing. */}
          <Link href={overviewHref} prefetch={false}>
            {ERROR_COPY.home}
          </Link>
        </Button>
      </div>
    </div>
  );
}
