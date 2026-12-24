// Which items of a row fit, and which go into a "More" menu (D-338). Pure, so the tab strips and
// action rows that use it (`OverflowTabs`, `OverflowActions`) share one tested rule:
// - items keep their order; the first ones that fit stay in the row;
// - once anything overflows, room is kept for the More button;
// - the active item (the current tab) always stays in the row, in place of the last item that
//   fits, or alone when it is wider than that.

export interface OverflowOptions {
  /** Space between items, and between the last item and the More button. */
  gap: number;
  /** Width of the More button. */
  moreWidth: number;
  /** Index of the item that must stay visible (the current tab), if any. */
  active?: number | undefined;
}

export interface OverflowSplit {
  /** Indexes shown in the row, in order. */
  visible: number[];
  /** Indexes in the More menu, in order. */
  overflow: number[];
}

const span = (widths: readonly number[], indexes: readonly number[], gap: number) =>
  indexes.reduce((total, index) => total + (widths[index] ?? 0), 0) +
  Math.max(0, indexes.length - 1) * gap;

export function splitOverflow(
  widths: readonly number[],
  available: number,
  { gap, moreWidth, active }: OverflowOptions,
): OverflowSplit {
  const all = widths.map((_, index) => index);
  // Not laid out yet (0 wide), or everything fits: no menu.
  if (available <= 0 || span(widths, all, gap) <= available) {
    return { visible: all, overflow: [] };
  }
  const room = available - moreWidth - gap;
  const visible: number[] = [];
  for (const index of all) {
    if (span(widths, [...visible, index], gap) > room) break;
    visible.push(index);
  }
  if (active !== undefined && active >= 0 && active < widths.length && !visible.includes(active)) {
    // Drop items from the end until the active one fits beside the rest.
    while (visible.length > 0 && span(widths, [...visible, active], gap) > room) visible.pop();
    visible.push(active);
  }
  const shown = new Set(visible);
  return { visible, overflow: all.filter((index) => !shown.has(index)) };
}
