// Pinned and recent records in the side panel (D-354): run, flow, agent and contract pages the
// member opened in this workspace, newest first, and the ones they pinned. Kept per browser and
// per workspace in localStorage: a convenience, not data, so it never reaches the server. Names
// are the ones the page showed (no guest data: runs show their ID). Pure: the hook and unit tests
// share it.

import { parseConsolePath } from './console-nav';

type RecordKind = 'run' | 'flow' | 'agent' | 'contract';

export interface RecentRecord {
  /** Relative to the workspace, as `runs/run_…`, so an organisation slug change never breaks it. */
  path: string;
  kind: RecordKind;
  id: string;
  label: string;
  /** ISO time of the last visit. */
  at: string;
}

export interface RecordStore {
  pinned: RecentRecord[];
  recent: RecentRecord[];
}

export const EMPTY_RECORDS: RecordStore = { pinned: [], recent: [] };

/** How many of each the panel keeps. */
export const RECORD_LIMITS = { pinned: 5, recent: 5 } as const;

export const recordsStorageKey = (workspaceId: string) => `weir.records.${workspaceId}`;

const KIND_BY_SECTION: Readonly<Record<string, RecordKind>> = {
  runs: 'run',
  flows: 'flow',
  agents: 'agent',
  contracts: 'contract',
};

const SECTION_BY_KIND = Object.fromEntries(
  Object.entries(KIND_BY_SECTION).map(([section, kind]) => [kind, section]),
) as Readonly<Record<RecordKind, string>>;

const ID_PATTERN = /^[a-z]{2,8}_[0-9a-z]{1,40}$/;
const MAX_LABEL = 120;

/** The record a detail page shows, or null for any other page. */
export function recordFromPath(
  pathname: string,
  label: string | undefined,
  at: string,
): RecentRecord | null {
  const path = parseConsolePath(pathname);
  if (!path) return null;
  const kind = KIND_BY_SECTION[path.section];
  const [id, ...more] = path.rest;
  if (!kind || id === undefined || more.length > 0 || !ID_PATTERN.test(id)) return null;
  const name = label?.trim().slice(0, MAX_LABEL) || id;
  return { path: `${path.section}/${id}`, kind, id, label: name, at };
}

function isRecord(value: unknown): value is RecentRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.path === 'string' &&
    typeof r.id === 'string' &&
    typeof r.label === 'string' &&
    typeof r.at === 'string' &&
    typeof r.kind === 'string' &&
    r.kind in SECTION_BY_KIND &&
    ID_PATTERN.test(r.id) &&
    r.path === `${SECTION_BY_KIND[r.kind as RecordKind]}/${r.id}`
  );
}

/** Whatever localStorage held, as a store; anything malformed is dropped. */
export function parseRecords(raw: string | null): RecordStore {
  if (!raw) return EMPTY_RECORDS;
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof RecordStore, unknown>>;
    const list = (items: unknown, limit: number) =>
      (Array.isArray(items) ? items.filter(isRecord) : []).slice(0, limit);
    return {
      pinned: list(value.pinned, RECORD_LIMITS.pinned),
      recent: list(value.recent, RECORD_LIMITS.recent),
    };
  } catch {
    return EMPTY_RECORDS;
  }
}

/** A visit: first in Recent (once), and a pinned copy takes the newer name. */
export function visitRecord(store: RecordStore, record: RecentRecord): RecordStore {
  const pinned = store.pinned.map((p) => (p.path === record.path ? { ...record } : p));
  const recent = [record, ...store.recent.filter((r) => r.path !== record.path)];
  return { pinned, recent: recent.slice(0, RECORD_LIMITS.recent) };
}

export function isPinned(store: RecordStore, path: string): boolean {
  return store.pinned.some((p) => p.path === path);
}

/** Pins a record at the end of Pinned; the oldest pin gives way past the limit. */
export function pinRecord(store: RecordStore, record: RecentRecord): RecordStore {
  if (isPinned(store, record.path)) return store;
  return { ...store, pinned: [...store.pinned, record].slice(-RECORD_LIMITS.pinned) };
}

export function unpinRecord(store: RecordStore, path: string): RecordStore {
  return { ...store, pinned: store.pinned.filter((p) => p.path !== path) };
}

/** Recent without the pinned ones, which already show above it. */
export function recentOnly(store: RecordStore): RecentRecord[] {
  return store.recent.filter((r) => !isPinned(store, r.path));
}
