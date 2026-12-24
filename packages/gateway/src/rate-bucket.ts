// Token buckets of the Rate limit check (FR-22 #5, D-131), stored in `rate_buckets`. A bucket holds
// at most `limit` tokens and refills continuously at `limit / 60` tokens per second on the
// gateway's clock. Taking a token is one atomic upsert, so concurrent publishes can never take
// more tokens than the bucket holds, with or without the gateway's workspace lock (D-77).

import type { OrgId, Tx, WorkspaceId } from '@weir/db';
import { sql } from 'drizzle-orm';
import type { RateBucketSpec, RateBucketState } from './types';

/** Seconds over which a bucket refills from empty to full, unless its spec says otherwise. */
const RATE_WINDOW_SECONDS = 60;

const perSecond = (limit: number, windowSeconds = RATE_WINDOW_SECONDS) => limit / windowSeconds;

/** Rounds up to whole seconds, ignoring floating-point dust (17.000000000001 is 17). */
const wholeSeconds = (seconds: number) => Math.ceil(seconds - 1e-9);

/** Whole seconds, at least 1, until the bucket holds one token. */
export function secondsUntilToken(
  state: Pick<RateBucketState, 'tokens' | 'limit'> & { windowSeconds?: number | undefined },
): number {
  return Math.max(
    1,
    wholeSeconds((1 - state.tokens) / perSecond(state.limit, state.windowSeconds)),
  );
}

/** Whole seconds until the bucket is full again (0 when it is). */
export function secondsUntilFull(
  state: Pick<RateBucketState, 'tokens' | 'limit'> & { windowSeconds?: number | undefined },
): number {
  return Math.max(
    0,
    wholeSeconds((state.limit - state.tokens) / perSecond(state.limit, state.windowSeconds)),
  );
}

/**
 * Takes one token from the bucket, creating it full on first use. Returns the state after the
 * take, or the state at `now` with `granted: false` when the bucket holds less than one token.
 */
export async function takeToken(
  tx: Tx,
  ids: { orgId: OrgId; workspaceId: WorkspaceId },
  bucket: RateBucketSpec,
  now: Date,
): Promise<RateBucketState> {
  const nowIso = now.toISOString();
  const rate = perSecond(bucket.limit, bucket.windowSeconds);
  // `refill` is the bucket at `now`: stored tokens plus what accrued since, capped at the limit.
  const refill = sql`least(${bucket.limit}::float8, rate_buckets.tokens
      + greatest(0, extract(epoch from (${nowIso}::timestamptz - rate_buckets.refilled_at)))
        * ${rate}::float8)`;
  const taken = await tx.execute<{ tokens: number }>(sql`
    insert into rate_buckets (org_id, workspace_id, key, tokens, refilled_at)
    values (${ids.orgId}, ${ids.workspaceId}, ${bucket.key}, ${bucket.limit - 1}::float8,
            ${nowIso}::timestamptz)
    on conflict (workspace_id, key) do update
       set tokens = ${refill} - 1,
           refilled_at = greatest(rate_buckets.refilled_at, ${nowIso}::timestamptz)
     where ${refill} >= 1
    returning tokens`);
  const row = taken.rows[0];
  if (row) return { granted: true, tokens: Number(row.tokens), limit: bucket.limit };

  // Refused: read the bucket at `now` to say how long until the next token (advisory only).
  const current = await tx.execute<{ tokens: number }>(sql`
    select ${refill} as tokens from rate_buckets
     where workspace_id = ${ids.workspaceId} and key = ${bucket.key}`);
  const tokens = Number(current.rows[0]?.tokens ?? 0);
  return { granted: false, tokens, limit: bucket.limit };
}

/** Gives back a token taken in this transaction (the next bucket refused the event). */
export async function returnToken(
  tx: Tx,
  workspaceId: WorkspaceId,
  bucket: RateBucketSpec,
): Promise<void> {
  await tx.execute(sql`
    update rate_buckets set tokens = least(${bucket.limit}::float8, tokens + 1)
     where workspace_id = ${workspaceId} and key = ${bucket.key}`);
}
