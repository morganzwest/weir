import { describe, expect, it } from 'vitest';
import { initialListState, type ListPage, listReducer, newestKnown } from './live-list';

const row = (id: string, second: number) => ({
  id,
  ts: `2026-12-05T10:00:${String(second).padStart(2, '0')}.000Z`,
});

const page = (
  items: ReturnType<typeof row>[],
  remaining = 0,
): ListPage<ReturnType<typeof row>> => ({
  items,
  nextCursor: remaining > 0 ? (items.at(-1) ?? null) : null,
  remaining,
});

const ids = (rows: { item: { id: string } }[]) => rows.map((r) => r.item.id);

describe('live Events list', () => {
  const start = initialListState(page([row('c', 3), row('b', 2)], 1));

  it('starts from a server page with no row flashing', () => {
    expect(ids(start.rows)).toEqual(['c', 'b']);
    expect(start.rows.every((r) => !r.fresh)).toBe(true);
    expect(start.remaining).toBe(1);
  });

  it('appends the next page without duplicates and takes its cursor', () => {
    const next = listReducer(start, { type: 'more', page: page([row('b', 2), row('a', 1)]) });
    expect(ids(next.rows)).toEqual(['c', 'b', 'a']);
    expect(next.remaining).toBe(0);
    expect(next.nextCursor).toBeNull();
    expect(next.rows.at(-1)?.fresh).toBe(false);
  });

  it('puts live arrivals on top, newest first, marked to flash once', () => {
    const next = listReducer(start, {
      type: 'arrived',
      items: [row('d', 4), row('e', 5), row('c', 3)],
      hold: false,
    });
    expect(ids(next.rows)).toEqual(['e', 'd', 'c', 'b']);
    expect(next.rows.map((r) => r.fresh)).toEqual([true, true, false, false]);
  });

  it('holds arrivals while the table is being read and shows them on release', () => {
    const held = listReducer(start, { type: 'arrived', items: [row('d', 4)], hold: true });
    expect(ids(held.rows)).toEqual(['c', 'b']);
    expect(ids(held.held)).toEqual(['d']);
    expect(newestKnown(held)).toEqual(row('d', 4));
    const more = listReducer(held, {
      type: 'arrived',
      items: [row('e', 5), row('d', 4)],
      hold: true,
    });
    expect(ids(more.held)).toEqual(['e', 'd']);
    const released = listReducer(more, { type: 'release' });
    expect(ids(released.rows)).toEqual(['e', 'd', 'c', 'b']);
    expect(released.held).toEqual([]);
  });

  it('keeps the same state object when nothing changes', () => {
    expect(listReducer(start, { type: 'arrived', items: [row('c', 3)], hold: false })).toBe(start);
    expect(listReducer(start, { type: 'release' })).toBe(start);
  });

  it('resets to a fresh page', () => {
    const next = listReducer(start, { type: 'reset', page: page([row('z', 9)]) });
    expect(ids(next.rows)).toEqual(['z']);
    expect(newestKnown(initialListState(page([])))).toBeNull();
  });
});
