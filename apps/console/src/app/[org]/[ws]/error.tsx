'use client';

// Error boundary inside the app shell (shell polish): a page or its data failed, but the sidebar
// and topbar stay, with "Try again" and a way back to this workspace's overview.

import { usePathname } from 'next/navigation';
import { parseConsolePath, workspaceBase } from '../../../lib/console-nav';
import { ErrorState } from '../../_components/error-state';

export default function WorkspaceError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const path = parseConsolePath(usePathname());
  const overview = path ? `${workspaceBase(path.org, path.ws)}/overview` : '/';
  return (
    <>
      <title>Something went wrong · Weir</title>
      <ErrorState digest={error.digest} reset={reset} overviewHref={overview} />
    </>
  );
}
