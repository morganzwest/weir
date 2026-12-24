'use client';

// Measures a row and splits its items into those that fit and those for a "More" menu (D-338).
// The items are rendered twice: once in an invisible, out-of-flow copy that is never squeezed
// (`measure`), so every item keeps its natural width, and once for real. The split itself is
// `splitOverflow`, which is pure and unit tested.

import { useLayoutEffect, useRef, useState } from 'react';
import { type OverflowSplit, splitOverflow } from '../../lib/overflow';

const sameSplit = (a: OverflowSplit, b: OverflowSplit) =>
  a.visible.join() === b.visible.join() && a.overflow.join() === b.overflow.join();

export function useOverflowSplit(count: number, active?: number) {
  const container = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const [split, setSplit] = useState<OverflowSplit>(() => ({
    visible: Array.from({ length: count }, (_, index) => index),
    overflow: [],
  }));

  useLayoutEffect(() => {
    const row = container.current;
    const copy = measure.current;
    if (!row || !copy) return;
    const run = () => {
      const items = Array.from(copy.querySelectorAll<HTMLElement>('[data-overflow-item]'));
      const more = copy.querySelector<HTMLElement>('[data-overflow-more]');
      const gap = Number.parseFloat(getComputedStyle(copy).columnGap) || 0;
      const next = splitOverflow(
        items.map((item) => item.getBoundingClientRect().width),
        row.clientWidth,
        { gap, moreWidth: more?.getBoundingClientRect().width ?? 0, active },
      );
      setSplit((previous) => (sameSplit(previous, next) ? previous : next));
    };
    run();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(run);
    observer.observe(row);
    observer.observe(copy);
    return () => observer.disconnect();
    // The observer on the measuring copy re-runs the split when items are added, removed or
    // relabelled, since the copy's width changes with them.
  }, [active]);

  return { container, measure, split };
}

/**
 * Classes for the box around the measuring copy: out of flow, invisible, never focusable, and
 * clipped to nothing, so the copy never widens the page (it would make a narrow screen scroll
 * sideways). Clipping does not change how the copy lays out, so its widths stay true.
 */
export const MEASURE_BOX_CLASS =
  'pointer-events-none invisible absolute top-0 left-0 size-0 overflow-hidden';

/** Classes for the measuring copy itself: one line at its natural width, items never squeezed. */
export const MEASURE_CLASS = 'flex w-max items-center [&>*]:shrink-0';
