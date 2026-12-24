'use client';

// Last-resort error boundary (shell polish): the root layout itself failed, so this renders its
// own document. Same copy as every other error page, in Weir dark (D-206: the default when no
// preference can be read, as nothing else of the layout runs here).

import { ErrorState } from './_components/error-state';
import { fontVariables } from './fonts';
import './globals.css';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en-GB" className={`dark ${fontVariables}`}>
      <head>
        <title>Something went wrong · Weir</title>
      </head>
      <body>
        <main className="flex min-h-dvh items-center justify-center p-4 sm:p-6">
          <ErrorState
            digest={error.digest}
            reset={reset}
            overviewHref="/"
            className="flex w-full max-w-[560px] flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center"
          />
        </main>
      </body>
    </html>
  );
}
