'use client';

// The causation trace of one correlation, live (T2.9, SPEC FR-26, FR-78, prototype main-pages.md
// §4.3, D-109): shared by the event sheet's "Causation trace" tab and the run page's card. Refetches
// when a ledger message of the correlation arrives on `events` or `runs` (a new event, a run that
// started, moved or ended), when a run shown here is touched (D-105), and after a stream gap.
// Refetches are coalesced to one per animation frame.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { CausationTrace } from '@weir/core';
import { Button, CausationTree, Skeleton } from '@weir/ui';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { causationTraceAction } from '../../actions/events';
import { formatTime } from '../../lib/events/format';
import type { TenantParams } from '../../server/tenant-context';
import { type LiveSignal, useLiveTopic } from '../live/live-provider';
import { traceRunIds } from './trace-runs';

export interface CausationTracePanelProps {
  params: TenantParams;
  workspaceId: string;
  base: string;
  correlationId: string;
  timeZone: string;
  /** The event or run this page is about. */
  highlightId: string;
  /** Opens an event in place (event sheet); otherwise events link to the Events page. */
  onSelectEvent?: ((id: string) => void) | undefined;
  /** Server-rendered trace (run page), shown until the first refetch. */
  initialTrace?: CausationTrace | undefined;
}

/** Outside the live topic keys: this panel decides itself which signals concern it. */
export const traceQueryKey = (workspaceId: string, correlationId: string) =>
  ['ws', workspaceId, 'trace', correlationId] as const;

export function CausationTracePanel({
  params,
  workspaceId,
  base,
  correlationId,
  timeZone,
  highlightId,
  onSelectEvent,
  initialTrace,
}: CausationTracePanelProps) {
  const queryClient = useQueryClient();
  const key = traceQueryKey(workspaceId, correlationId);
  const trace = useQuery({
    queryKey: key,
    queryFn: async () => {
      const result = await causationTraceAction(params, correlationId);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    ...(initialTrace && initialTrace.correlationId === correlationId
      ? { initialData: initialTrace }
      : {}),
    // Live signals refresh it; nothing else makes it stale.
    staleTime: Number.POSITIVE_INFINITY,
  });

  const runIds = useMemo(() => traceRunIds(trace.data?.nodes ?? []), [trace.data]);
  const frame = useRef<number | null>(null);
  const refresh = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = window.requestAnimationFrame(() => {
      frame.current = null;
      void queryClient.invalidateQueries({ queryKey: traceQueryKey(workspaceId, correlationId) });
    });
  }, [queryClient, workspaceId, correlationId]);
  useEffect(
    () => () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    },
    [],
  );

  const onSignal = useCallback(
    (signal: LiveSignal) => {
      if (
        signal.kind === 'stale' ||
        (signal.kind === 'message' && signal.message.correlationId === correlationId) ||
        (signal.kind === 'touch' &&
          (signal.touch.subject === null || runIds.has(signal.touch.subject.id)))
      ) {
        refresh();
      }
    },
    [correlationId, runIds, refresh],
  );
  useLiveTopic('events', undefined, { invalidate: false, onSignal });
  useLiveTopic('runs', undefined, { invalidate: false, onSignal });

  const time = useCallback((iso: string) => formatTime(iso, timeZone), [timeZone]);

  if (!trace.data) {
    return trace.isError ? (
      <div className="flex flex-col items-start gap-3">
        <p className="text-[13px] text-muted-foreground">Could not load the causation trace.</p>
        <Button variant="outline" size="sm" onClick={() => void trace.refetch()}>
          Try again
        </Button>
      </div>
    ) : (
      <div className="flex flex-col gap-2" aria-hidden="true" data-testid="trace-loading">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="ml-6 h-6 w-1/2" />
        <Skeleton className="ml-12 h-6 w-1/2" />
      </div>
    );
  }

  return (
    <CausationTree
      data-testid="causation-trace"
      nodes={trace.data.nodes}
      correlationId={correlationId}
      highlightId={highlightId}
      formatTime={time}
      onSelectEvent={onSelectEvent}
      eventHref={(id) => `${base}/events?${new URLSearchParams({ event: id })}`}
      runHref={(id) => `${base}/runs/${encodeURIComponent(id)}`}
      agentHref={(id) => `${base}/agents/${encodeURIComponent(id)}`}
      linkComponent={Link}
      truncatedAt={trace.data.truncatedAt}
    />
  );
}
