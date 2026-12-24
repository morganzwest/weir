// FR-22 #6 Hop limit: refuse when hop > policy.maxHops and loop detection is on. The hop itself is
// derived from the causation event, never taken from the caller (D-79).

import type { CheckContext, CheckOutcome } from '../types';

export function checkHopLimit({ event, policy }: CheckContext): CheckOutcome {
  const { hop } = event;
  const { maxHops, loopDetect } = policy;
  if (!loopDetect) return { ok: true, d: `${hop} of ${maxHops} (loop detection off)` };
  if (hop > maxHops) {
    return {
      ok: false,
      d: `${hop} of ${maxHops}`,
      reason: `Hop limit exceeded (${hop} of ${maxHops}): possible loop between flows or agents`,
    };
  }
  return { ok: true, d: `${hop} of ${maxHops}` };
}
