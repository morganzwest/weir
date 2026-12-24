// Runs (T2.8, SPEC FR-74, prototype main-pages.md §5, D-105). The server renders the first page
// for the filters in the URL, the tab counts, the flows of the Flow filter and whether the
// workspace has runs at all; the client view keeps them live and handles paging.

import { countRuns, listRunFlowOptions, listRuns, workspaceHasRuns } from '@weir/core';
import { parseRunFilters, RUN_PAGE_SIZE } from '@weir/schemas';
import type { Metadata } from 'next';
import { getTenantContext } from '../../../../server/tenant-context';
import { RunsView } from './runs-view';

export const metadata: Metadata = { title: 'Runs' };

export default async function RunsPage({ params, searchParams }: PageProps<'/[org]/[ws]/runs'>) {
  const ctx = await getTenantContext(params);
  const filters = parseRunFilters(await searchParams);
  const [page, counts, flows, hasRuns] = await Promise.all([
    listRuns(ctx, { filters, limit: RUN_PAGE_SIZE }),
    countRuns(ctx, { test: filters.test }),
    listRunFlowOptions(ctx),
    workspaceHasRuns(ctx),
  ]);
  const { org, ws } = await params;

  return (
    <RunsView
      params={{ org, ws }}
      base={`/${encodeURIComponent(ctx.org.slug)}/${encodeURIComponent(ctx.workspace.id)}`}
      workspaceId={ctx.workspace.id}
      timeZone={ctx.org.timeZone}
      initialFilters={filters}
      initialPage={page}
      initialCounts={counts}
      flows={flows}
      initialHasRuns={hasRuns}
    />
  );
}
