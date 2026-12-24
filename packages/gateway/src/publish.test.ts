import type { EventId } from '@weir/db';
import { GatewayBlocked, RateLimited, type WeirEvent } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { assertAccepted, blockedError } from './publish';
import type { PublishResult } from './types';

const EVENT_ID = 'evt_01h455vb4pex5vsknk084sn03a' as EventId;

function result(patch: Partial<PublishResult>, reason: string | null): PublishResult {
  return {
    event: { id: EVENT_ID, reason } as unknown as WeirEvent,
    accepted: false,
    checks: [],
    duplicateOf: null,
    routed: { runIds: [], turnIds: [], resumedRunIds: [] },
    ledgerSeq: 1,
    ...patch,
  };
}

describe('blockedError (D-87, D-131)', () => {
  it('answers a rate-limited event with RateLimited and the seconds to wait', () => {
    const error = blockedError(
      result(
        {
          checks: [{ k: 'Rate limit', ok: false, d: 'No capacity left' }],
          rateLimit: { limit: 6, remaining: 0, resetSeconds: 60, retryAfterSeconds: 10 },
        },
        'Rate limit reached: 6 events per minute',
      ),
    );
    expect(error).toBeInstanceOf(RateLimited);
    expect(error.toProblemDetails()).toMatchObject({
      status: 429,
      code: 'rate_limited',
      detail: 'Rate limit reached: 6 events per minute',
      eventId: EVENT_ID,
      retryAfter: 10,
    });
  });

  it('answers any other block with GatewayBlocked and the duplicated event', () => {
    const duplicateOf = 'evt_01h455vb4pex5vsknk084sn03b' as EventId;
    const error = blockedError(
      result(
        {
          checks: [{ k: 'Idempotency', ok: false, d: `Duplicate of ${duplicateOf}` }],
          duplicateOf,
        },
        'Duplicate',
      ),
    );
    expect(error).toBeInstanceOf(GatewayBlocked);
    expect(error.toProblemDetails()).toMatchObject({ status: 422, eventId: EVENT_ID, duplicateOf });
  });

  it('falls back to the given detail and throws from assertAccepted', () => {
    const blocked = result({ checks: [{ k: 'Hop limit', ok: false, d: '9 of 8' }] }, null);
    expect(blockedError(blocked, 'The gateway blocked the message.').detail).toBe(
      'The gateway blocked the message.',
    );
    expect(() => assertAccepted(blocked)).toThrow(GatewayBlocked);
    expect(() => assertAccepted({ ...blocked, accepted: true })).not.toThrow();
  });
});
