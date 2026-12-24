// FR-22 #5 Rate limit (D-131): token buckets in Postgres. Every event takes a token from its
// source's bucket (API key, agent, webhook or channel, D-139; `policy.sourceRateLimit` per minute) and from the
// workspace's bucket (`policy.rateLimit` per minute). Buckets refill continuously and hold one
// minute's worth. When the workspace bucket refuses, the source token is given back.

import type { EventSource } from '@weir/schemas';
import { secondsUntilFull, secondsUntilToken } from '../rate-bucket';
import type {
  CheckContext,
  CheckOutcome,
  RateBucketSpec,
  RateBucketState,
  RateLimitStatus,
} from '../types';

/** The source's own bucket and how the copy names it, or null for sources without one. */
export function sourceBucket(
  source: EventSource,
  limit: number,
): { spec: RateBucketSpec; thing: string } | null {
  if (source.id === undefined) return null;
  switch (source.kind) {
    case 'api':
      return { spec: { key: `api_key:${source.id}`, limit }, thing: 'API key' };
    case 'mcp':
      // D-265: an OAuth grant shares the key namespace (`api_key:ogr_…`, which the bucket key
      // check allows) but is named as what it is.
      return {
        spec: { key: `api_key:${source.id}`, limit },
        thing: source.id.startsWith('ogr_') ? 'MCP client' : 'API key',
      };
    case 'agent':
      return { spec: { key: `agent:${source.id}`, limit }, thing: 'agent' };
    case 'webhook':
      return { spec: { key: `webhook:${source.id}`, limit }, thing: 'webhook' };
    case 'channel':
      // D-139: a channel (web chat, the Playground) is not a webhook to the person reading the copy.
      return { spec: { key: `channel:${source.id}`, limit }, thing: 'channel' };
    default:
      return null;
  }
}

const left = (state: RateBucketState) => Math.max(0, Math.floor(state.tokens));

function status(state: RateBucketState): RateLimitStatus {
  return {
    limit: state.limit,
    remaining: left(state),
    resetSeconds: secondsUntilFull(state),
    retryAfterSeconds: state.granted ? null : secondsUntilToken(state),
  };
}

/** The tighter bucket: fewer whole tokens left, then the smaller limit. */
function tighter(a: RateBucketState, b: RateBucketState): RateBucketState {
  if (left(a) !== left(b)) return left(a) < left(b) ? a : b;
  return a.limit <= b.limit ? a : b;
}

function refused(state: RateBucketState, thing: string | null): CheckOutcome {
  const wait = secondsUntilToken(state);
  const per = `${state.limit} events per minute`;
  return thing === null
    ? {
        ok: false,
        d: `No capacity left: ${per}. Try again in ${wait} s`,
        reason: `Rate limit reached: ${per}`,
        rateLimit: status(state),
      }
    : {
        ok: false,
        d: `No capacity left for this ${thing}: ${per}. Try again in ${wait} s`,
        reason: `Rate limit reached for this ${thing}: ${per}`,
        rateLimit: status(state),
      };
}

export async function checkRateLimit({
  event,
  policy,
  facts,
}: CheckContext): Promise<CheckOutcome> {
  const own = sourceBucket(event.source, policy.sourceRateLimit);
  const sourceState = own ? await facts.takeRateToken(own.spec) : null;
  if (own && sourceState && !sourceState.granted) return refused(sourceState, own.thing);

  const workspace = await facts.takeRateToken({ key: 'workspace', limit: policy.rateLimit });
  if (!workspace.granted) {
    if (own) await facts.returnRateToken(own.spec);
    return refused(workspace, null);
  }

  const d = `${left(workspace)} of ${workspace.limit} left this minute`;
  if (!own || !sourceState) return { ok: true, d, rateLimit: status(workspace) };
  return {
    ok: true,
    d: `${d}; ${left(sourceState)} of ${sourceState.limit} left for this ${own.thing}`,
    rateLimit: status(tighter(sourceState, workspace)),
  };
}
