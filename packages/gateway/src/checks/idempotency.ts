// FR-22 #8 Idempotency (D-06, D-80): refuse an event whose key matches an accepted event of the
// workspace within `policy.idemWindowMin` minutes, and point at the original. Replays bypass it
// (FR-25, D-08).

import type { CheckContext, CheckOutcome } from '../types';

export async function checkIdempotency({
  event,
  policy,
  now,
  facts,
}: CheckContext): Promise<CheckOutcome> {
  if (event.replayOf) return { ok: true, d: 'Bypassed for replay' };
  const key = event.idempotencyKey;
  if (key === null) return { ok: true, d: 'No idempotency key' };
  const window = policy.idemWindowMin;
  const since = new Date(now.getTime() - window * 60_000).toISOString();
  const original = await facts.findAcceptedByKey(key, since);
  if (original) {
    return {
      ok: false,
      d: `Duplicate of ${original}`,
      reason: `Duplicate: same idempotency key as ${original} within ${window} minutes`,
      duplicateOf: original,
    };
  }
  return { ok: true, d: 'No earlier event with this key' };
}
