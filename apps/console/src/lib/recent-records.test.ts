import { describe, expect, it } from 'vitest';
import {
  EMPTY_RECORDS,
  isPinned,
  parseRecords,
  pinRecord,
  RECORD_LIMITS,
  type RecentRecord,
  recentOnly,
  recordFromPath,
  unpinRecord,
  visitRecord,
} from './recent-records';

const WS = 'ws_01jzzzzzzzzzzzzzzzzzzzzzzz';
const base = `/acme/${WS}`;
const AT = '2026-12-14T09:00:00.000Z';

const rec = (n: number, kind: RecentRecord['kind'] = 'run'): RecentRecord => {
  const prefix = { run: 'run', flow: 'flw', agent: 'agt', contract: 'ctr' }[kind];
  const section = { run: 'runs', flow: 'flows', agent: 'agents', contract: 'contracts' }[kind];
  return { path: `${section}/${prefix}_${n}`, kind, id: `${prefix}_${n}`, label: `R${n}`, at: AT };
};

describe('recordFromPath (D-354)', () => {
  it('reads run, flow, agent and contract detail pages', () => {
    expect(recordFromPath(`${base}/flows/flw_01abc`, 'Late checkout', AT)).toEqual({
      path: 'flows/flw_01abc',
      kind: 'flow',
      id: 'flw_01abc',
      label: 'Late checkout',
      at: AT,
    });
    // A run with no name yet shows its ID.
    expect(recordFromPath(`${base}/runs/run_01abc`, undefined, AT)?.label).toBe('run_01abc');
  });

  it('ignores lists, tabs, other pages and malformed IDs', () => {
    expect(recordFromPath(`${base}/runs`, undefined, AT)).toBeNull();
    expect(recordFromPath(`${base}/settings/members`, undefined, AT)).toBeNull();
    expect(recordFromPath(`${base}/events/evt_1`, undefined, AT)).toBeNull();
    expect(recordFromPath(`${base}/runs/run_1/more`, undefined, AT)).toBeNull();
    expect(recordFromPath(`${base}/runs/<script>`, undefined, AT)).toBeNull();
    expect(recordFromPath('/sign-in', undefined, AT)).toBeNull();
  });

  it('clips a long name', () => {
    expect(recordFromPath(`${base}/agents/agt_1`, 'x'.repeat(500), AT)?.label).toHaveLength(120);
  });
});

describe('the record store (D-354)', () => {
  it('puts the latest visit first, once, and keeps five', () => {
    let store = EMPTY_RECORDS;
    for (let n = 1; n <= 7; n += 1) store = visitRecord(store, rec(n));
    store = visitRecord(store, rec(5));
    expect(store.recent.map((r) => r.id)).toEqual(['run_5', 'run_7', 'run_6', 'run_4', 'run_3']);
    expect(store.recent).toHaveLength(RECORD_LIMITS.recent);
  });

  it('pins once, drops the oldest pin past the limit and unpins', () => {
    let store = EMPTY_RECORDS;
    for (let n = 1; n <= 6; n += 1) store = pinRecord(store, rec(n, 'flow'));
    store = pinRecord(store, rec(6, 'flow'));
    expect(store.pinned.map((r) => r.id)).toEqual(['flw_2', 'flw_3', 'flw_4', 'flw_5', 'flw_6']);
    store = unpinRecord(store, 'flows/flw_4');
    expect(isPinned(store, 'flows/flw_4')).toBe(false);
  });

  it('leaves pinned records out of Recent and renames a pin on a visit', () => {
    let store = pinRecord(visitRecord(EMPTY_RECORDS, rec(1)), rec(1));
    store = visitRecord(store, rec(2));
    expect(recentOnly(store).map((r) => r.id)).toEqual(['run_2']);
    store = visitRecord(store, { ...rec(1), label: 'Renamed' });
    expect(store.pinned[0]?.label).toBe('Renamed');
  });

  it('parses what it wrote and drops anything malformed', () => {
    const store = pinRecord(visitRecord(EMPTY_RECORDS, rec(1)), rec(2, 'agent'));
    expect(parseRecords(JSON.stringify(store))).toEqual(store);
    expect(parseRecords(null)).toEqual(EMPTY_RECORDS);
    expect(parseRecords('not json')).toEqual(EMPTY_RECORDS);
    expect(
      parseRecords(
        JSON.stringify({
          recent: [rec(1), { ...rec(2), path: 'https://evil.example' }, { id: 'x' }, 'text'],
          pinned: 'nope',
        }),
      ),
    ).toEqual({ pinned: [], recent: [rec(1)] });
  });
});
