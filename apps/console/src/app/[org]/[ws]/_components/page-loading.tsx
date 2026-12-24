// Route change placeholder inside the app shell (shell polish, CONVENTIONS §10.2, D-194): every
// console page renders on the server, so while the next one loads the shell stays interactive and
// the view shows a neutral skeleton (page header and cards) instead of the old page.
//
// Each section's `loading.tsx` renders this. There is none at the workspace level or for Settings,
// Developers and the catch-all: those pages call notFound() for unknown tabs and paths, and below a
// loading boundary the response would already be streaming with status 200 instead of 404.

import { Skeleton } from '@weir/ui';

export function PageLoading() {
  return (
    <div aria-busy="true" data-page-loading>
      <span className="sr-only" role="status">
        Loading…
      </span>
      <div className="mb-5 flex flex-col gap-2">
        <Skeleton className="h-7 w-48" />
        <Skeleton className="h-4 w-full max-w-[520px]" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {['a', 'b', 'c', 'd'].map((key) => (
          <Skeleton key={key} className="h-[104px] rounded-xl" />
        ))}
      </div>
      <Skeleton className="mt-4 h-[280px] rounded-xl" />
    </div>
  );
}
