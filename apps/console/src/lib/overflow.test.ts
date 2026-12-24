import { describe, expect, it } from 'vitest';
import { splitOverflow } from './overflow';

// Widths in px; gap 8, a More button 64 wide.
const opts = { gap: 8, moreWidth: 64 };

describe('splitOverflow (D-338)', () => {
  it('shows everything when it all fits, with no More button', () => {
    expect(splitOverflow([80, 80, 80], 260, opts)).toEqual({ visible: [0, 1, 2], overflow: [] });
  });

  it('counts the gaps between items', () => {
    // 80 + 8 + 80 + 8 + 80 = 256 fits in 256 exactly.
    expect(splitOverflow([80, 80, 80], 256, opts).overflow).toEqual([]);
    expect(splitOverflow([80, 80, 80], 255, opts).overflow).not.toEqual([]);
  });

  it('reserves room for the More button once anything overflows', () => {
    // 80 + 8 + 80 + 8 + More 64 = 240; the third item goes into More.
    expect(splitOverflow([80, 80, 80], 250, opts)).toEqual({ visible: [0, 1], overflow: [2] });
    // 80 + 8 + More 64 = 152 at 200: only one item stays out.
    expect(splitOverflow([80, 80, 80], 200, opts)).toEqual({ visible: [0], overflow: [1, 2] });
  });

  it('keeps the active item visible by swapping it for the last one that fits', () => {
    expect(splitOverflow([80, 80, 80, 80], 250, { ...opts, active: 3 })).toEqual({
      visible: [0, 3],
      overflow: [1, 2],
    });
  });

  it('keeps a wide active item visible even when it needs more than one slot', () => {
    expect(splitOverflow([60, 60, 60, 150], 260, { ...opts, active: 3 })).toEqual({
      visible: [3],
      overflow: [0, 1, 2],
    });
  });

  it('puts everything in More when not even one item fits beside it', () => {
    expect(splitOverflow([120, 120], 100, opts)).toEqual({ visible: [], overflow: [0, 1] });
  });

  it('still shows a lone active item when it is all that fits', () => {
    expect(splitOverflow([120, 120], 100, { ...opts, active: 1 })).toEqual({
      visible: [1],
      overflow: [0],
    });
  });

  it('handles an empty list and an unmeasured container', () => {
    expect(splitOverflow([], 300, opts)).toEqual({ visible: [], overflow: [] });
    // Before layout the container is 0 wide: show everything rather than flash a More menu.
    expect(splitOverflow([80, 80], 0, opts)).toEqual({ visible: [0, 1], overflow: [] });
  });
});
