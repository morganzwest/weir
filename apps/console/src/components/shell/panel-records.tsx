'use client';

// Pinned and Recent in the side panel (D-354): the run, flow, agent and contract pages this member
// opened in the workspace, kept in this browser (lib/recent-records.ts). A visit is recorded once
// the page knows the record's name (<BreadcrumbLabel>), or straight away for a run, which shows its
// ID. Each row pins or unpins from a small button that appears on hover and on focus.

import { cn, Tooltip, TooltipContent, TooltipTrigger } from '@weir/ui';
import { Pin, PinOff } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { formatAgoShort } from '../../lib/overview/format';
import {
  EMPTY_RECORDS,
  isPinned,
  parseRecords,
  pinRecord,
  type RecentRecord,
  type RecordStore,
  recentOnly,
  recordFromPath,
  recordsStorageKey,
  unpinRecord,
  visitRecord,
} from '../../lib/recent-records';
import { useBreadcrumbLabel } from './breadcrumb-label';
import { useLandmarkContainer } from './landmark-container';

/** Same-tab writes do not fire `storage`, so the store announces its own. */
const CHANGED = 'weir:records';

function read(key: string): RecordStore {
  try {
    return parseRecords(window.localStorage.getItem(key));
  } catch {
    return EMPTY_RECORDS;
  }
}

function write(key: string, store: RecordStore) {
  try {
    window.localStorage.setItem(key, JSON.stringify(store));
  } catch {
    // Storage full or blocked: the lists are a convenience, so they just do not update.
  }
  window.dispatchEvent(new Event(CHANGED));
}

function subscribe(onChange: () => void) {
  window.addEventListener('storage', onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener('storage', onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

/** The workspace's records, from localStorage; empty on the server and before hydration. */
function useRecordStore(workspaceId: string) {
  const key = recordsStorageKey(workspaceId);
  // useSyncExternalStore needs a stable snapshot: cache the parse per raw string.
  const [cache] = useState(() => ({ raw: null as string | null, store: EMPTY_RECORDS }));
  const snapshot = useCallback(() => {
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(key);
    } catch {
      raw = null;
    }
    if (raw !== cache.raw) {
      cache.raw = raw;
      cache.store = parseRecords(raw);
    }
    return cache.store;
  }, [key, cache]);
  const store = useSyncExternalStore(subscribe, snapshot, () => EMPTY_RECORDS);
  const update = useCallback(
    (change: (current: RecordStore) => RecordStore) => write(key, change(read(key))),
    [key],
  );
  return { store, update };
}

/** Records a visit to the current detail page. Renders nothing. */
export function RecordVisits({ workspaceId }: { workspaceId: string }) {
  const pathname = usePathname();
  const label = useBreadcrumbLabel(pathname);
  const { update } = useRecordStore(workspaceId);
  useEffect(() => {
    const record = recordFromPath(pathname, label, new Date().toISOString());
    // Wait for a flow, agent or contract name; a run's crumb is its ID.
    if (!record || (record.kind !== 'run' && label === undefined)) return;
    update((current) => visitRecord(current, record));
  }, [pathname, label, update]);
  return null;
}

function RecordRow({
  record,
  base,
  pinned,
  now,
  onToggle,
}: {
  record: RecentRecord;
  base: string;
  pinned: boolean;
  now: number;
  onToggle: () => void;
}) {
  const pathname = usePathname();
  const href = `${base}/${record.path}`;
  const current = pathname === href;
  const showId = record.label !== record.id;
  const landmark = useLandmarkContainer();
  const action = pinned ? `Unpin ${record.label}` : `Pin ${record.label}`;
  return (
    <li className="group/record relative">
      <Link
        href={href}
        aria-current={current ? 'page' : undefined}
        className={cn(
          'flex min-h-8 w-full flex-col justify-center rounded-md py-1 pr-8 pl-2.5 text-sidebar-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring max-[900px]:min-h-11',
          current && 'bg-sidebar-accent font-semibold',
        )}
      >
        {showId ? (
          <span className="truncate font-mono text-[11px] text-muted-foreground leading-4">
            {record.id}
          </span>
        ) : null}
        <span
          className={cn(
            'truncate text-[12.5px] leading-4',
            !showId && 'font-mono text-[11.5px]',
            record.kind === 'agent' && 'text-agent',
          )}
        >
          {record.label}
        </span>
        {pinned ? null : <span className="sr-only">, opened {formatAgoShort(record.at, now)}</span>}
      </Link>
      {pinned ? null : (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[11px] text-muted-foreground tabular-nums group-focus-within/record:opacity-0 group-hover/record:opacity-0 pointer-coarse:hidden"
        >
          {formatAgoShort(record.at, now).replace(' ago', '')}
        </span>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            ref={landmark.ref}
            type="button"
            aria-label={action}
            onClick={onToggle}
            className="absolute top-1/2 right-1 grid size-6 -translate-y-1/2 place-items-center rounded-sm text-muted-foreground opacity-0 outline-none hover:bg-sidebar-border hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-focus-within/record:opacity-100 group-hover/record:opacity-100 pointer-coarse:opacity-100"
          >
            {pinned ? (
              <PinOff aria-hidden="true" className="size-3.5" />
            ) : (
              <Pin aria-hidden="true" className="size-3.5" />
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="right" container={landmark.container}>
          {pinned ? 'Unpin' : 'Pin'}
        </TooltipContent>
      </Tooltip>
    </li>
  );
}

function useNowMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** The two lists, under the section's pages. Nothing at all until something was opened. */
export function PanelRecords({ workspaceId, base }: { workspaceId: string; base: string }) {
  const { store, update } = useRecordStore(workspaceId);
  const now = useNowMinute();
  const recent = recentOnly(store);
  if (store.pinned.length === 0 && recent.length === 0) return null;
  const group = (label: string, records: RecentRecord[], pinned: boolean) =>
    records.length === 0 ? null : (
      <div className="mt-3">
        <h2 className="flex h-6 items-center px-2.5 font-semibold text-[11.5px] text-muted-foreground">
          {label}
        </h2>
        <ul aria-label={label} className="flex flex-col gap-0.5">
          {records.map((record) => (
            <RecordRow
              key={record.path}
              record={record}
              base={base}
              pinned={pinned}
              now={now}
              onToggle={() =>
                update((current) =>
                  isPinned(current, record.path)
                    ? unpinRecord(current, record.path)
                    : pinRecord(current, record),
                )
              }
            />
          ))}
        </ul>
      </div>
    );
  return (
    <div data-panel-records className="mt-3 border-t pt-1">
      {group('Pinned', store.pinned, true)}
      {group('Recent', recent, false)}
    </div>
  );
}
