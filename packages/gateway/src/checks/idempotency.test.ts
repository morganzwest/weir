import { describe, expect, it, vi } from 'vitest';
import { checkContext, EVT, NOW } from '../test-helpers';
import { checkIdempotency } from './idempotency';

describe('Idempotency check (FR-22 #8, D-06)', () => {
  it('passes events without a key without looking anything up', async () => {
    expect(await checkIdempotency(checkContext())).toEqual({ ok: true, d: 'No idempotency key' });
  });

  it('passes a key not seen within the window', async () => {
    const findAcceptedByKey = vi.fn(async () => null);
    const context = checkContext(
      { idempotencyKey: 'AA-1:early' },
      { facts: { findAcceptedByKey } },
    );
    expect(await checkIdempotency(context)).toEqual({
      ok: true,
      d: 'No earlier event with this key',
    });
    expect(findAcceptedByKey).toHaveBeenCalledWith(
      'AA-1:early',
      new Date(NOW.getTime() - 60 * 60_000).toISOString(),
    );
  });

  it('blocks a duplicate and returns the original event ID', async () => {
    const context = checkContext(
      { idempotencyKey: 'AA-1:early' },
      { policy: { idemWindowMin: 15 }, facts: { findAcceptedByKey: async () => EVT } },
    );
    expect(await checkIdempotency(context)).toEqual({
      ok: false,
      d: `Duplicate of ${EVT}`,
      reason: `Duplicate: same idempotency key as ${EVT} within 15 minutes`,
      duplicateOf: EVT,
    });
  });

  it('is bypassed for replays (FR-25)', async () => {
    const context = checkContext({ replayOf: EVT, idempotencyKey: null });
    expect(await checkIdempotency(context)).toEqual({ ok: true, d: 'Bypassed for replay' });
  });
});
