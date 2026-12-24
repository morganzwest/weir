import { describe, expect, it } from 'vitest';
import { combineRunPages, headLeavesGap, type OlderPage, pagesShowing } from './run-pages';

const T0 = Date.parse('2026-12-05T10:00:00.000Z');
const row = (n: number, correlationId = `cor_${n}`) => ({
  id: `run_${String(n).padStart(26, '0')}`,
  createdAt: new Date(T0 + n * 1000).toISOString(),
  correlationId,
});
const cursorOf = (r: ReturnType<typeof row>) => ({ createdAt: r.createdAt, id: r.id });
const page = (
  rows: ReturnType<typeof row>[],
  from: ReturnType<typeof row>,
): OlderPage<ReturnType<typeof row>> => ({
  cursor: cursorOf(from),
  items: rows,
  remaining: 0,
  nextCursor: null,
});

describe('Runs list pages (D-196)', () => {
  it('appends older pages after the head and drops repeats, keeping the head copy', () => {
    const head = [row(9), row(8), row(7)];
    const older = [page([row(7), row(6), row(5)], row(7)), page([row(4)], row(5))];
    expect(combineRunPages(head, older).map((r) => r.id)).toEqual(
      [9, 8, 7, 6, 5, 4].map((n) => row(n).id),
    );
  });

  it('spots a full head that no longer reaches the first older page', () => {
    const first = page([row(3), row(2)], row(4));
    expect(headLeavesGap([row(9), row(8)], 2, first)).toBe(true);
    expect(headLeavesGap([row(5), row(4)], 2, first)).toBe(false);
    expect(headLeavesGap([row(9)], 2, first)).toBe(false);
    expect(headLeavesGap([row(9), row(8)], 2, undefined)).toBe(false);
  });

  it('finds the older pages a live signal is about, by run or correlation', () => {
    const older = [page([row(3), row(2, 'cor_x')], row(4)), page([row(1)], row(2))];
    expect(pagesShowing(older, { subjectId: row(1).id, correlationId: null })).toEqual([1]);
    expect(pagesShowing(older, { subjectId: 'stp_1', correlationId: 'cor_x' })).toEqual([0]);
    expect(pagesShowing(older, { subjectId: 'run_nope', correlationId: 'cor_nope' })).toEqual([]);
  });
});
