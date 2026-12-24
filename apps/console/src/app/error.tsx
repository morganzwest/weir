'use client';

// Error boundary outside the app shell (shell polish): a failure in the workspace layout itself or
// in a page without the shell. Full-page, like the not-found page.

import { ErrorState } from './_components/error-state';

export default function RootError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center p-4 sm:p-6">
      <title>Something went wrong · Weir</title>
      <ErrorState
        digest={error.digest}
        reset={reset}
        overviewHref="/"
        className="flex w-full max-w-[560px] flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center"
      />
    </main>
  );
}
