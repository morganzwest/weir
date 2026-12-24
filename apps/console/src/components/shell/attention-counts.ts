'use client';

// The shell's live counts (D-135, D-354): pending approvals, open hand-offs, active runs and runs
// failed in the last 24 hours. The layout supplies the first values so the first paint is right;
// each count then follows its live topic at most every 2 s (D-146). The rail and the side panel
// read the same queries, so a count never disagrees with itself.

import { useQuery } from '@tanstack/react-query';
import { APPROVAL_COUNT_CAP } from '@weir/schemas';
import { approvalCountsAction } from '../../actions/approvals';
import { openHandoffsCountAction } from '../../actions/handoffs';
import { activeRunsCountAction, recentFailedRunsCountAction } from '../../actions/runs';
import { liveQueryKey } from '../live/live-provider';
import { useLiveRefresh } from '../live/use-live-refresh';
import type { ShellData } from './shell-data';

type Params = Pick<ShellData, 'org' | 'workspace'>;

const isHandoffEntry = (message: { type: string }) => message.type.startsWith('handoff.');

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** Pending approvals; the Approvals page's decisions refresh it through its topic key. */
function usePendingApprovals(data: Params, initial: number): number {
  const key = liveQueryKey(data.workspace.id, 'approvals', 'badge');
  useLiveRefresh('approvals', key);
  const query = useQuery({
    queryKey: key,
    queryFn: async () =>
      unwrap(await approvalCountsAction({ org: data.org.slug, ws: data.workspace.id })).pending,
    initialData: initial,
  });
  return Math.min(query.data, APPROVAL_COUNT_CAP + 1);
}

/** Open hand-offs; follows `handoff.*` ledger entries only. Off without `runs:read`. */
function useOpenHandoffs(data: Params, initial: number | undefined): number | undefined {
  const key = liveQueryKey(data.workspace.id, 'ledger', 'handoffs-badge');
  useLiveRefresh('ledger', key, 2_000, isHandoffEntry);
  const query = useQuery({
    queryKey: key,
    queryFn: async () =>
      unwrap(await openHandoffsCountAction({ org: data.org.slug, ws: data.workspace.id })),
    initialData: initial,
    enabled: initial !== undefined,
  });
  return initial === undefined ? undefined : query.data;
}

/** Runs running or waiting, test runs included (the Overview KPI). Off without `runs:read`. */
function useActiveRuns(data: Params, initial: number | undefined): number | undefined {
  const key = liveQueryKey(data.workspace.id, 'runs', 'badge');
  useLiveRefresh('runs', key);
  const query = useQuery({
    queryKey: key,
    queryFn: async () =>
      unwrap(await activeRunsCountAction({ org: data.org.slug, ws: data.workspace.id })),
    initialData: initial,
    enabled: initial !== undefined,
  });
  return initial === undefined ? undefined : query.data;
}

/** Production runs failed in the last 24 hours. Off without `runs:read`. */
function useRecentFailedRuns(data: Params, initial: number | undefined): number | undefined {
  const key = liveQueryKey(data.workspace.id, 'runs', 'failed-badge');
  useLiveRefresh('runs', key);
  const query = useQuery({
    queryKey: key,
    queryFn: async () =>
      unwrap(await recentFailedRunsCountAction({ org: data.org.slug, ws: data.workspace.id })),
    initialData: initial,
    enabled: initial !== undefined,
  });
  return initial === undefined ? undefined : query.data;
}

/** Everything the shell shows, read once per render of the shell. */
export interface AttentionCounts {
  approvals: number;
  handoffs: number | undefined;
  activeRuns: number | undefined;
  failedRuns: number | undefined;
}

export function useAttentionCounts(data: ShellData): AttentionCounts {
  return {
    approvals: usePendingApprovals(data, data.pendingApprovals ?? 0),
    handoffs: useOpenHandoffs(data, data.openHandoffs),
    activeRuns: useActiveRuns(data, data.activeRuns),
    failedRuns: useRecentFailedRuns(data, data.failedRuns),
  };
}

/** The Operate rail badge: everything waiting for a person (approvals and hand-offs). */
export function needsYouTotal(counts: AttentionCounts): number {
  return counts.approvals + (counts.handoffs ?? 0);
}
