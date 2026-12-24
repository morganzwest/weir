'use client';

// Live updates for one workspace (T1.7, FR-26, NFR-03, CONVENTIONS §6, D-90). The provider keeps a
// single stream per tab on every topic; components follow a topic with useLiveTopic(), which
// refreshes that topic's TanStack Query caches and can patch them from the message. The shell's
// live indicator reads useLiveStatus().

import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import {
  LIVE_TOPICS,
  type LiveMessage,
  type LiveReady,
  type LiveTopic,
  type LiveTouch,
} from '@weir/schemas';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { LiveConnection, type LiveStatus } from '../../lib/live/live-connection';
import { expiredSignInPath } from '../../lib/live/session-expired';

/**
 * What a topic listener is told: a new entry, a change without an entry (`touch`, D-105), or
 * that it may have missed some (refetch).
 */
export type LiveSignal =
  | { kind: 'message'; message: LiveMessage }
  | { kind: 'touch'; touch: LiveTouch }
  | { kind: 'stale' };
type Listener = (signal: LiveSignal) => void;

interface LiveContextValue {
  workspaceId: string;
  status: LiveStatus;
  subscribe: (topic: LiveTopic, listener: Listener) => () => void;
}

const LiveContext = createContext<LiveContextValue | null>(null);

/**
 * Query keys for live data: everything of a workspace's topic lives under
 * `['ws', workspaceId, topic, ...]`, so a live message or a reset refreshes exactly those queries.
 * Page tasks (T1.8 onwards) key their queries with it.
 * @public
 */
export function liveQueryKey(workspaceId: string, topic: LiveTopic, ...rest: unknown[]) {
  return ['ws', workspaceId, topic, ...rest] as const;
}

export function LiveProvider({
  workspaceId,
  children,
}: {
  workspaceId: string;
  children: ReactNode;
}) {
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const listeners = useRef(new Map<LiveTopic, Set<Listener>>());

  useEffect(() => {
    const emit = (topic: LiveTopic, signal: LiveSignal) => {
      for (const listener of listeners.current.get(topic) ?? []) listener(signal);
    };
    let opened = false;
    const connection = new LiveConnection({
      workspaceId,
      topics: LIVE_TOPICS,
      onStatus: setStatus,
      onReady: (ready: LiveReady) => {
        // A fresh stream after the first one could not replay the gap: listeners refetch.
        if (opened && !ready.resumed)
          for (const topic of LIVE_TOPICS) emit(topic, { kind: 'stale' });
        opened = true;
      },
      onMessage: (topic, message) => emit(topic, { kind: 'message', message }),
      onTouch: (touch) => emit(touch.topic, { kind: 'touch', touch }),
      onReset: () => {
        for (const topic of LIVE_TOPICS) emit(topic, { kind: 'stale' });
      },
      // D-189: the session expired (FR-15) or was revoked: sign in again, then come back here.
      onSignedOut: () => {
        window.location.assign(
          expiredSignInPath(`${window.location.pathname}${window.location.search}`),
        );
      },
    });
    setStatus('connecting');
    connection.start();
    const online = () => connection.retryNow();
    // The browser knows before the socket does: show Reconnecting at once.
    const offline = () => connection.drop();
    const visible = () => {
      if (document.visibilityState === 'visible') connection.retryNow();
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', visible);
      connection.stop();
    };
  }, [workspaceId]);

  const subscribe = useCallback((topic: LiveTopic, listener: Listener) => {
    const set = listeners.current.get(topic) ?? new Set<Listener>();
    set.add(listener);
    listeners.current.set(topic, set);
    return () => {
      set.delete(listener);
    };
  }, []);

  const value = useMemo<LiveContextValue>(
    () => ({ workspaceId, status, subscribe }),
    [workspaceId, status, subscribe],
  );

  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

function useLive(): LiveContextValue {
  const value = useContext(LiveContext);
  if (!value) throw new Error('useLiveTopic and useLiveStatus need a LiveProvider.');
  return value;
}

/** The stream's state for the shell indicator: connecting, live or reconnecting. */
export function useLiveStatus(): LiveStatus {
  return useLive().status;
}

/** Coalesces invalidations of one topic into one refetch per animation frame. */
function scheduleInvalidate(
  client: QueryClient,
  key: readonly unknown[],
  pending: { id: number | null },
) {
  if (pending.id !== null) return;
  pending.id = window.requestAnimationFrame(() => {
    pending.id = null;
    void client.invalidateQueries({ queryKey: key });
  });
}

/**
 * Follows a live topic of the current workspace. Every message (and every gap the stream could
 * not replay, and every touch) refreshes the queries under `liveQueryKey(workspaceId, topic)`;
 * pass `onMessage` to patch caches or local state directly from the IDs it carries, and
 * `options.onSignal` to see touches and gaps too. Returns the stream's status.
 */
export function useLiveTopic(
  topic: LiveTopic,
  onMessage?: (message: LiveMessage) => void,
  options: { invalidate?: boolean; onSignal?: (signal: LiveSignal) => void } = {},
): LiveStatus {
  const { workspaceId, status, subscribe } = useLive();
  const client = useQueryClient();
  const handler = useRef(onMessage);
  handler.current = onMessage;
  const signalHandler = useRef(options.onSignal);
  signalHandler.current = options.onSignal;
  const invalidate = options.invalidate ?? true;

  useEffect(() => {
    const pending = { id: null as number | null };
    const key = liveQueryKey(workspaceId, topic);
    const unsubscribe = subscribe(topic, (signal) => {
      if (signal.kind === 'message') handler.current?.(signal.message);
      signalHandler.current?.(signal);
      if (invalidate) scheduleInvalidate(client, key, pending);
    });
    return () => {
      unsubscribe();
      if (pending.id !== null) window.cancelAnimationFrame(pending.id);
    };
  }, [workspaceId, topic, subscribe, client, invalidate]);

  return status;
}
