'use client';

// Refreshes one Overview query when its live topic speaks, at most once per `intervalMs`: a busy
// workspace publishes many messages a second, and the dashboard's aggregates only need to move a
// few times a second, not refetch (and cancel) on every message (D-146).

import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import type { LiveMessage, LiveTopic } from '@weir/schemas';
import { useCallback, useEffect, useRef } from 'react';
import { type LiveSignal, useLiveTopic } from './live-provider';

/**
 * `only` narrows a busy topic to the messages the query depends on (the side panel's hand-off
 * count follows `handoff.*` entries on the ledger topic, D-354); a resync always refreshes.
 */
export function useLiveRefresh(
  topic: LiveTopic,
  queryKey: QueryKey,
  intervalMs = 2_000,
  only?: (message: LiveMessage) => boolean,
) {
  const client = useQueryClient();
  const timer = useRef<number | null>(null);
  const last = useRef(0);
  const key = useRef(queryKey);
  key.current = queryKey;
  const filter = useRef(only);
  filter.current = only;

  const onSignal = useCallback(
    (signal: LiveSignal) => {
      if (signal.kind === 'message' && filter.current && !filter.current(signal.message)) return;
      if (timer.current !== null) return;
      const wait = Math.max(0, last.current + intervalMs - Date.now());
      timer.current = window.setTimeout(() => {
        timer.current = null;
        last.current = Date.now();
        void client.invalidateQueries({ queryKey: key.current });
      }, wait);
    },
    [client, intervalMs],
  );

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  return useLiveTopic(topic, undefined, { invalidate: false, onSignal });
}
