// Runs the checks in order (FR-22): every check is recorded on the event; after the first hard
// failure the remaining checks do not run and are recorded as skipped (`ok: null`).

import type { EventId } from '@weir/db';
import { type EventCheck, type GatewayCheckName, SKIPPED_CHECK_DETAIL } from '@weir/schemas';
import type { CheckContext, CheckList, RateLimitStatus } from './types';

export interface Verdict {
  checks: EventCheck[];
  /** The first failing check, or null when every check passed. */
  blocked: { check: GatewayCheckName; reason: string; duplicateOf: EventId | null } | null;
  /** What the Rate limit check reported, when it ran (D-131). */
  rateLimit: RateLimitStatus | null;
}

export async function runChecks(list: CheckList, context: CheckContext): Promise<Verdict> {
  const checks: EventCheck[] = [];
  let blocked: Verdict['blocked'] = null;
  let rateLimit: RateLimitStatus | null = null;
  for (const [k, check] of list) {
    if (blocked) {
      checks.push({ k, ok: null, d: SKIPPED_CHECK_DETAIL });
      continue;
    }
    const outcome = await check(context);
    checks.push({ k, ok: outcome.ok, d: outcome.d });
    if (outcome.rateLimit) rateLimit = outcome.rateLimit;
    if (!outcome.ok) {
      blocked = { check: k, reason: outcome.reason, duplicateOf: outcome.duplicateOf ?? null };
    }
  }
  return { checks, blocked, rateLimit };
}
