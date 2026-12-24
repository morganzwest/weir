'use client';

// A conversation's log, kept live (FR-46, D-124, D-272, D-273, D-317): shared by the Playground
// and the conversation drawer. Ledger, event and run messages of the conversation's correlation
// refetch the log and its causation trace (coalesced to one refetch per animation frame); while
// a turn runs, `replies` touches refetch the replies being written.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PlaygroundConversation, PlaygroundReplyDraft } from '@weir/core';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  playgroundConversationAction,
  playgroundReplyDraftsAction,
} from '../../actions/playground';
import type { TenantParams } from '../../server/tenant-context';
import { type LiveSignal, useLiveTopic } from '../live/live-provider';
import { traceQueryKey } from '../trace/causation-trace-panel';

export function conversationQueryKey(workspaceId: string, conversationId: string | null) {
  return ['ws', workspaceId, 'playground', conversationId ?? ''] as const;
}

export function useConversationLog(
  params: TenantParams,
  workspaceId: string,
  conversationId: string | null,
) {
  const queryClient = useQueryClient();
  const logKey = useMemo(
    () => conversationQueryKey(workspaceId, conversationId),
    [workspaceId, conversationId],
  );
  const log = useQuery({
    queryKey: logKey,
    queryFn: async (): Promise<PlaygroundConversation> => {
      const result = await playgroundConversationAction(params, conversationId);
      if (result.ok) return result.value;
      throw new Error(result.error);
    },
    enabled: conversationId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    // Live signals refresh it; while the agent is thinking, a slow poll covers a missed signal.
    refetchInterval: (query) => (query.state.data?.typing ? 3_000 : false),
  });
  const data = conversationId ? log.data : undefined;
  const correlationId = data?.correlationId ?? null;

  const frame = useRef<number | null>(null);
  const refresh = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = window.requestAnimationFrame(() => {
      frame.current = null;
      void queryClient.invalidateQueries({ queryKey: logKey });
      if (correlationId) {
        void queryClient.invalidateQueries({
          queryKey: traceQueryKey(workspaceId, correlationId),
        });
      }
    });
  }, [queryClient, logKey, workspaceId, correlationId]);
  useEffect(
    () => () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    },
    [],
  );
  const runIds = useMemo(() => new Set(data?.runIds ?? []), [data]);
  const onSignal = useCallback(
    (signal: LiveSignal) => {
      if (!conversationId) return;
      if (
        signal.kind === 'stale' ||
        (signal.kind === 'message' &&
          correlationId !== null &&
          signal.message.correlationId === correlationId) ||
        (signal.kind === 'touch' && signal.touch.subject && runIds.has(signal.touch.subject.id))
      ) {
        refresh();
      }
    },
    [conversationId, correlationId, runIds, refresh],
  );
  // Agent turns settle on the ledger topic only (D-123); events and runs carry the rest.
  useLiveTopic('ledger', undefined, { invalidate: false, onSignal });
  useLiveTopic('events', undefined, { invalidate: false, onSignal });
  useLiveTopic('runs', undefined, { invalidate: false, onSignal });

  // D-272, D-273: replies being written. Under the log's key, so a log refresh refetches them too.
  const thinking = data?.typing ?? false;
  const draftsKey = useMemo(() => [...logKey, 'writing'] as const, [logKey]);
  const drafts = useQuery({
    queryKey: draftsKey,
    queryFn: async (): Promise<PlaygroundReplyDraft[]> => {
      const result = await playgroundReplyDraftsAction(params, conversationId);
      if (result.ok) return result.value.drafts;
      throw new Error(result.error);
    },
    enabled: conversationId !== null && thinking,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const draftFrame = useRef<number | null>(null);
  const refreshDrafts = useCallback(() => {
    if (draftFrame.current !== null) return;
    draftFrame.current = window.requestAnimationFrame(() => {
      draftFrame.current = null;
      void queryClient.invalidateQueries({ queryKey: draftsKey, exact: true });
    });
  }, [queryClient, draftsKey]);
  useEffect(
    () => () => {
      if (draftFrame.current !== null) window.cancelAnimationFrame(draftFrame.current);
    },
    [],
  );
  const onReplySignal = useCallback(
    (signal: LiveSignal) => {
      // Touches name turns of the whole workspace: only a conversation with a turn running reads.
      // A touch without a subject (over the hub's subject cap in one flush) means refetch too.
      if (!conversationId || !thinking) return;
      if (
        signal.kind === 'stale' ||
        (signal.kind === 'touch' &&
          (signal.touch.subject === null || signal.touch.subject.kind === 'turn'))
      ) {
        refreshDrafts();
      }
    },
    [conversationId, thinking, refreshDrafts],
  );
  useLiveTopic('replies', undefined, { invalidate: false, onSignal: onReplySignal });

  const items = useMemo(() => data?.items ?? [], [data]);
  // A finished reply in the log replaces the one being written.
  const writing = useMemo(() => {
    if (!thinking) return [];
    const shown = new Set(items.map((i) => i.id));
    return (drafts.data ?? []).filter((d) => !shown.has(`${d.turnId}:reply`));
  }, [thinking, items, drafts.data]);
  const details = useMemo(
    () => new Map((data?.turns ?? []).map((t) => [t.turnId, t] as const)),
    [data],
  );

  return { log, data, correlationId, items, writing, details };
}
