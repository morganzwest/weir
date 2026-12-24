import { describe, expect, it } from 'vitest';
import {
  decidedLine,
  formatAgo,
  type InboxRow,
  mergeInbox,
  nextSelection,
  pendingLine,
  slaText,
} from './inbox';

type Item = { id: string; status: string };
const item = (id: string, status = 'pending'): Item => ({ id, status });
const rows = (...items: Item[]): InboxRow<Item>[] => items.map((i) => ({ item: i, fresh: false }));
const ids = (list: InboxRow<Item>[]) => list.map((r) => r.item.id);

describe('mergeInbox (live list, CLAUDE.md UI rules)', () => {
  it('shows the first fetch without flashing', () => {
    expect(mergeInbox([], [item('a'), item('b')], false)).toEqual(rows(item('a'), item('b')));
  });

  it('flashes items that arrive live once, wherever they land', () => {
    const merged = mergeInbox(rows(item('a'), item('b')), [item('a'), item('b'), item('c')], false);
    expect(merged.map((r) => [r.item.id, r.fresh])).toEqual([
      ['a', false],
      ['b', false],
      ['c', true],
    ]);
    const again = mergeInbox(merged, [item('a'), item('b'), item('c')], false);
    expect(again.every((r) => !r.fresh)).toBe(true);
  });

  it('removes decided items when nobody is reading the list', () => {
    expect(ids(mergeInbox(rows(item('a'), item('b')), [item('b')], false))).toEqual(['b']);
  });

  it('while reading, keeps every item in place, updates them and adds new ones at the end', () => {
    const merged = mergeInbox(
      rows(item('a'), item('b'), item('c')),
      [item('n'), item('a', 'approved'), item('c')],
      true,
    );
    expect(merged.map((r) => [r.item.id, r.item.status, r.fresh])).toEqual([
      ['a', 'approved', false],
      ['b', 'pending', false],
      ['c', 'pending', false],
      ['n', 'pending', true],
    ]);
  });

  it('switching tab replaces the list without flashing', () => {
    expect(mergeInbox(rows(item('a')), [item('x')], false, true)).toEqual(rows(item('x')));
  });
});

describe('nextSelection (prototype: first item, then the oldest pending after a decision)', () => {
  const list = [item('a'), item('b'), item('c')];
  it('keeps a selection that is still listed, else takes the first item', () => {
    expect(nextSelection(list, 'b')).toBe('b');
    expect(nextSelection(list, 'z')).toBe('a');
    expect(nextSelection(list, null)).toBe('a');
    expect(nextSelection([], 'a')).toBeNull();
  });

  it('skips the item just decided', () => {
    expect(nextSelection(list, 'a', 'a')).toBe('b');
    expect(nextSelection([item('a')], 'a', 'a')).toBeNull();
  });
});

describe('inbox copy (prototype main-pages.md §7)', () => {
  const now = Date.parse('2026-12-05T12:00:00.000Z');

  it('formats how long ago', () => {
    // The bell's compact form, one style on every list (D-203).
    expect(formatAgo('2026-12-05T11:59:58.000Z', now)).toBe('just now');
    expect(formatAgo('2026-12-05T11:59:30.000Z', now)).toBe('30s ago');
    expect(formatAgo('2026-12-05T11:48:00.000Z', now)).toBe('12m ago');
    expect(formatAgo('2026-12-05T09:30:00.000Z', now)).toBe('2h ago');
    expect(formatAgo('2026-12-02T12:00:00.000Z', now)).toBe('3d ago');
    expect(formatAgo('2026-12-05T12:00:10.000Z', now)).toBe('just now');
  });

  it('describes the SLA in words', () => {
    expect(slaText('PT15M')).toBe('15 min');
    expect(slaText('PT4H')).toBe('4 h');
    expect(slaText('nonsense')).toBe('nonsense');
  });

  it('builds the pending and decided lines', () => {
    expect(pendingLine({ createdAt: '2026-12-05T11:48:00.000Z', sla: 'PT15M' }, now)).toBe(
      'Waiting 12 min · SLA 15 min',
    );
    expect(
      decidedLine(
        {
          decidedAt: '2026-12-05T11:00:00.000Z',
          decidedByName: 'Tom Hughes',
          decidedByPerson: true,
        },
        now,
      ),
    ).toBe('Tom Hughes · 1h ago');
    expect(
      decidedLine(
        { decidedAt: '2026-12-05T11:00:00.000Z', decidedByName: null, decidedByPerson: true },
        now,
      ),
    ).toBe('Former member · 1h ago');
    expect(
      decidedLine(
        { decidedAt: '2026-12-05T11:00:00.000Z', decidedByName: null, decidedByPerson: false },
        now,
      ),
    ).toBe('System · 1h ago');
  });
});
