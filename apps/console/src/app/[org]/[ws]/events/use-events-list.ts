'use client';

// The Events list's data (FR-26, D-91, D-93): the first page from the server render, "Load more"
// by (ts, id) cursor, a reload when filters change, and live rows fetched after the newest known
// row whenever the `events` topic says something arrived. Rows that arrive while the table is
// being read (pointer or focus inside) are held and shown when it is left, so nothing moves under
// the person. While paused nothing is added; filters and pages stop at the pause cut-off, the
// newest stored event when the person paused (D-96).

import type { EventListItem, EventPage } from '@weir/core';
import type { EventCursor, EventListFilters, LiveMessage } from '@weir/schemas';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { loadEventsAction, loadNewerEventsAction } from '../../../../actions/events';
import { useLiveTopic } from '../../../../components/live/live-provider';
import {
  initialListState,
  type ListState,
  listReducer,
  newestKnown,
} from '../../../../lib/events/live-list';
import type { TenantParams } from '../../../../server/tenant-context';

type State = ListState<EventListItem>;

const isEventMessage = (message: LiveMessage) =>
  message.subject.kind === 'event' &&
  (message.type === 'event.received' || message.type === 'event.blocked');

export function useEventsList({
  params,
  filters,
  paused,
  until,
  initialPage,
}: {
  params: TenantParams;
  filters: EventListFilters;
  /** Nothing is added while paused. */
  paused: boolean;
  /** The pause cut-off from the server (D-96); null while not paused or not known yet. */
  until: EventCursor | null;
  initialPage: EventPage;
}) {
  const [state, dispatch] = useReducer(listReducer<EventListItem>, initialPage, initialListState);
  const [loadingMore, setLoadingMore] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [failed, setFailed] = useState(false);

  const latest = useRef({ state, filters, paused, until });
  latest.current = { state, filters, paused, until };
  /** Pointer or keyboard focus inside the table: hold arrivals (CLAUDE.md UI rules). */
  const reading = useRef({ pointer: false, focus: false });
  /** The mounted table; reading flags only count while it is there. */
  const table = useRef<HTMLTableElement | null>(null);
  /** A reload asked for while pausing, before the server named the cut-off. */
  const reloadWhenCut = useRef(false);

  /**
   * Whether the table is being read now. Pointer leave and blur do not fire when the table or
   * the focused row is removed (filters that match nothing, a reload), so the flags alone could
   * stay set and hold arrivals forever; the mounted table and the focused element are checked too.
   */
  const isReading = useCallback(() => {
    const element = table.current;
    if (!element) return false;
    return (
      reading.current.pointer ||
      (reading.current.focus && element.contains(element.ownerDocument.activeElement))
    );
  }, []);
  /** Bumped by every reload so late answers to older requests are dropped. */
  const generation = useRef(0);
  const newer = useRef({ running: false, again: false, reveal: false });

  const reload = useCallback(async () => {
    const { filters: current, paused: frozen, until: cut } = latest.current;
    if (frozen && !cut) {
      reloadWhenCut.current = true;
      return;
    }
    const mine = ++generation.current;
    setReloading(true);
    const result = await loadEventsAction(params, { filters: current, until: cut });
    if (mine !== generation.current) return;
    setReloading(false);
    if (result.ok) {
      setFailed(false);
      dispatch({ type: 'reset', page: result.value });
    } else {
      setFailed(true);
    }
  }, [params]);

  /**
   * Fetches rows newer than the newest known one; coalesces calls while one is running. `reveal`
   * shows them even while the table is being read: the person asked for them (resume, send).
   */
  const fetchNewer = useCallback(
    async (options: { reveal?: boolean } = {}) => {
      if (options.reveal) {
        newer.current.reveal = true;
        dispatch({ type: 'release' });
      }
      if (newer.current.running) {
        newer.current.again = true;
        return;
      }
      newer.current.running = true;
      try {
        do {
          newer.current.again = false;
          const { state: current, filters: currentFilters, paused: frozen } = latest.current;
          if (frozen) return;
          const mine = generation.current;
          const after = newestKnown(current);
          if (!after) {
            // Nothing shown yet: the first page is all new.
            const result = await loadEventsAction(params, { filters: currentFilters });
            if (mine !== generation.current || !result.ok || latest.current.paused) continue;
            if (result.value.items.length > 0) {
              dispatch({ type: 'reset', page: { ...result.value, items: [] } });
              dispatch({ type: 'arrived', items: result.value.items, hold: false });
            }
            continue;
          }
          const result = await loadNewerEventsAction(params, { filters: currentFilters, after });
          if (mine !== generation.current || !result.ok || latest.current.paused) continue;
          if (result.value.more) {
            // A burst larger than a page: start again from the newest page.
            await reload();
            continue;
          }
          const hold = !newer.current.reveal && isReading();
          newer.current.reveal = false;
          // Nobody is reading any more: rows held earlier go first, so the order stays right.
          if (!hold) dispatch({ type: 'release' });
          dispatch({ type: 'arrived', items: result.value.items, hold });
        } while (newer.current.again);
      } finally {
        newer.current.running = false;
      }
    },
    [params, reload, isReading],
  );

  useLiveTopic('events', (message) => {
    if (isEventMessage(message)) void fetchNewer();
  });

  // Filters changed (not the first render): reload from the top, up to the pause time.
  const filterKey = JSON.stringify(filters);
  const shownFilters = useRef(filterKey);
  useEffect(() => {
    if (filterKey === shownFilters.current) return;
    shownFilters.current = filterKey;
    void reload();
  }, [filterKey, reload]);

  // A reload deferred while pausing runs once the cut-off is known (or the pause is lifted).
  useEffect(() => {
    if (!reloadWhenCut.current || (paused && !until)) return;
    reloadWhenCut.current = false;
    void reload();
  }, [paused, until, reload]);

  const loadMore = useCallback(async () => {
    const { state: current, filters: currentFilters, until: cut } = latest.current;
    if (!current.nextCursor) return;
    const mine = generation.current;
    setLoadingMore(true);
    const result = await loadEventsAction(params, {
      filters: currentFilters,
      cursor: current.nextCursor,
      until: cut,
    });
    setLoadingMore(false);
    if (mine !== generation.current) return;
    if (result.ok) dispatch({ type: 'more', page: result.value });
    else setFailed(true);
  }, [params]);

  const setReading = useCallback((part: 'pointer' | 'focus', value: boolean) => {
    reading.current[part] = value;
    if (!reading.current.pointer && !reading.current.focus) dispatch({ type: 'release' });
  }, []);

  /**
   * Ref for the table. When it unmounts (no rows left to show) no leave or blur event comes, so
   * the reading flags are cleared here and held rows are shown.
   */
  const tableRef = useCallback((element: HTMLTableElement | null) => {
    table.current = element;
    if (element) return;
    reading.current = { pointer: false, focus: false };
    dispatch({ type: 'release' });
  }, []);

  /** Shows held rows now (pausing, or a send from this page). */
  const release = useCallback(() => dispatch({ type: 'release' }), []);

  return {
    state: state as State,
    loadingMore,
    reloading,
    failed,
    loadMore,
    reload,
    fetchNewer,
    setReading,
    tableRef,
    release,
  };
}
