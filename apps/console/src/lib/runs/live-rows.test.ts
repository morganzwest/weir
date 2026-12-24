import { describe, expect, it } from 'vitest';
import { mergeRuns, type ShownRun } from './live-rows';

type Row = { id: string; status: string };
const row = (id: string, status = 'running'): Row => ({ id, status });
const shown = (...rows: Row[]): ShownRun<Row>[] => rows.map((item) => ({ item, fresh: false }));
const ids = (rows: ShownRun<Row>[]) => rows.map((r) => r.item.id);

describe('mergeRuns', () => {
  it('shows the first fetch without flashing', () => {
    const merged = mergeRuns([], [row('b'), row('a')], false);
    expect(merged).toEqual({ rows: shown(row('b'), row('a')), held: 0 });
  });

  it('flashes new rows once and updates the others in place', () => {
    const merged = mergeRuns(
      shown(row('b'), row('a')),
      [row('c'), row('b', 'completed'), row('a')],
      false,
    );
    expect(merged.rows).toEqual([
      { item: row('c'), fresh: true },
      { item: row('b', 'completed'), fresh: false },
      { item: row('a'), fresh: false },
    ]);
    const again = mergeRuns(merged.rows, [row('c'), row('b', 'completed'), row('a')], false);
    expect(again.rows.every((r) => !r.fresh)).toBe(true);
  });

  it('adds older rows from Load more at the bottom without flashing, even while reading', () => {
    for (const hold of [false, true]) {
      const merged = mergeRuns(shown(row('c'), row('b')), [row('c'), row('b'), row('a')], hold);
      expect(merged.rows).toEqual(shown(row('c'), row('b'), row('a')));
      expect(merged.held).toBe(0);
    }
  });

  it('holds new rows and keeps rows that left the filter while the table is being read', () => {
    const merged = mergeRuns(
      shown(row('c'), row('b'), row('a')),
      [row('e'), row('c', 'failed'), row('d'), row('a')],
      true,
    );
    expect(ids(merged.rows)).toEqual(['c', 'b', 'a']);
    expect(merged.rows[0]?.item.status).toBe('failed');
    expect(merged.held).toBe(2);
    // Released: the server's list, new rows flashing.
    const released = mergeRuns(
      merged.rows,
      [row('e'), row('c', 'failed'), row('d'), row('a')],
      false,
    );
    expect(released.rows.map((r) => [r.item.id, r.fresh])).toEqual([
      ['e', true],
      ['c', false],
      ['d', true],
      ['a', false],
    ]);
  });

  it('empties when the server has nothing and the table is not being read', () => {
    expect(mergeRuns(shown(row('a')), [], false)).toEqual({ rows: [], held: 0 });
    expect(ids(mergeRuns(shown(row('a')), [], true).rows)).toEqual(['a']);
  });
});
