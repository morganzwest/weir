import { describe, expect, it } from 'vitest';
import { checkContext } from '../test-helpers';
import { checkHopLimit } from './hop-limit';

describe('Hop limit check (FR-22 #6)', () => {
  it('passes up to and including maxHops', () => {
    expect(checkHopLimit(checkContext({ hop: 0 }))).toEqual({ ok: true, d: '0 of 8' });
    expect(checkHopLimit(checkContext({ hop: 8 }))).toEqual({ ok: true, d: '8 of 8' });
  });

  it('blocks beyond maxHops with the prototype reason', () => {
    expect(checkHopLimit(checkContext({ hop: 9 }))).toEqual({
      ok: false,
      d: '9 of 8',
      reason: 'Hop limit exceeded (9 of 8): possible loop between flows or agents',
    });
  });

  it('uses the workspace policy', () => {
    expect(checkHopLimit(checkContext({ hop: 3 }, { policy: { maxHops: 2 } }))).toMatchObject({
      ok: false,
      reason: 'Hop limit exceeded (3 of 2): possible loop between flows or agents',
    });
  });

  it('never blocks when loop detection is off, and says so', () => {
    expect(checkHopLimit(checkContext({ hop: 40 }, { policy: { loopDetect: false } }))).toEqual({
      ok: true,
      d: '40 of 8 (loop detection off)',
    });
  });
});
