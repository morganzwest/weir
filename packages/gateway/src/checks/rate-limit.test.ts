import { describe, expect, it, vi } from 'vitest';
import { checkContext, KEY } from '../test-helpers';
import type { RateBucketSpec, RateBucketState } from '../types';
import { checkRateLimit, sourceBucket } from './rate-limit';

const AGENT = 'ag_01h455vb4pex5vsknk084sn02q';
const WEBHOOK = 'whk_01h455vb4pex5vsknk084sn02q';
const apiEvent = { source: { kind: 'api' as const, id: KEY, label: 'API key cdt_test' } };

/** Facts whose buckets hold the given tokens before the take (unknown keys are full). */
function buckets(before: Record<string, number>) {
  const takes: string[] = [];
  const returned: string[] = [];
  const takeRateToken = vi.fn(async (b: RateBucketSpec): Promise<RateBucketState> => {
    takes.push(b.key);
    const tokens = before[b.key] ?? b.limit;
    return tokens >= 1
      ? { granted: true, tokens: tokens - 1, limit: b.limit }
      : { granted: false, tokens, limit: b.limit };
  });
  const returnRateToken = vi.fn(async (b: RateBucketSpec) => {
    returned.push(b.key);
  });
  return { facts: { takeRateToken, returnRateToken }, takes, returned };
}

describe('Rate limit check (FR-22 #5, D-131)', () => {
  it('takes a token from the workspace bucket only for people, flows and schedules', async () => {
    const b = buckets({});
    const outcome = await checkRateLimit(checkContext({}, { facts: b.facts }));
    expect(outcome).toEqual({
      ok: true,
      d: '599 of 600 left this minute',
      rateLimit: { limit: 600, remaining: 599, resetSeconds: 1, retryAfterSeconds: null },
    });
    expect(b.takes).toEqual(['workspace']);
  });

  it('takes from the source bucket first, then the workspace, and reports the tighter one', async () => {
    const b = buckets({ [`api_key:${KEY}`]: 10, workspace: 400 });
    const outcome = await checkRateLimit(checkContext(apiEvent, { facts: b.facts }));
    expect(outcome).toEqual({
      ok: true,
      d: '399 of 600 left this minute; 9 of 300 left for this API key',
      // 291 tokens to refill at 5 per second.
      rateLimit: { limit: 300, remaining: 9, resetSeconds: 59, retryAfterSeconds: null },
    });
    expect(b.takes).toEqual([`api_key:${KEY}`, 'workspace']);
  });

  it('uses the policy limits', async () => {
    const b = buckets({});
    const outcome = await checkRateLimit(
      checkContext(apiEvent, { facts: b.facts, policy: { rateLimit: 5, sourceRateLimit: 2 } }),
    );
    expect(outcome).toMatchObject({
      ok: true,
      d: '4 of 5 left this minute; 1 of 2 left for this API key',
      rateLimit: { limit: 2, remaining: 1 },
    });
  });

  it('blocks when the workspace bucket is empty and gives the source token back', async () => {
    const b = buckets({ workspace: 0.25 });
    const outcome = await checkRateLimit(checkContext(apiEvent, { facts: b.facts }));
    // 0.75 of a token at 10 per second: under a second.
    expect(outcome).toEqual({
      ok: false,
      d: 'No capacity left: 600 events per minute. Try again in 1 s',
      reason: 'Rate limit reached: 600 events per minute',
      rateLimit: { limit: 600, remaining: 0, resetSeconds: 60, retryAfterSeconds: 1 },
    });
    expect(b.returned).toEqual([`api_key:${KEY}`]);
  });

  it('blocks when the source bucket is empty without touching the workspace bucket', async () => {
    const b = buckets({ [`agent:${AGENT}`]: 0 });
    const outcome = await checkRateLimit(
      checkContext(
        { source: { kind: 'agent', id: AGENT, label: 'Guest Experience' } },
        { facts: b.facts, policy: { sourceRateLimit: 6 } },
      ),
    );
    // One token at 0.1 per second.
    expect(outcome).toEqual({
      ok: false,
      d: 'No capacity left for this agent: 6 events per minute. Try again in 10 s',
      reason: 'Rate limit reached for this agent: 6 events per minute',
      rateLimit: { limit: 6, remaining: 0, resetSeconds: 60, retryAfterSeconds: 10 },
    });
    expect(b.takes).toEqual([`agent:${AGENT}`]);
    expect(b.returned).toEqual([]);
  });

  it('names a channel as a channel in the copy (D-139)', async () => {
    const b = buckets({ [`channel:${WEBHOOK}`]: 0 });
    const outcome = await checkRateLimit(
      checkContext(
        { source: { kind: 'channel', id: WEBHOOK, label: 'Website chat' } },
        { facts: b.facts, policy: { sourceRateLimit: 6 } },
      ),
    );
    expect(outcome).toMatchObject({
      ok: false,
      d: 'No capacity left for this channel: 6 events per minute. Try again in 10 s',
      reason: 'Rate limit reached for this channel: 6 events per minute',
    });
    expect(b.takes).toEqual([`channel:${WEBHOOK}`]);
  });

  it('gives API keys, MCP clients, agents, webhooks and channels their own bucket', () => {
    const of = (kind: string, id?: string) =>
      sourceBucket({ kind, id, label: 'x' } as never, 300)?.spec.key ?? null;
    expect(of('api', KEY)).toBe(`api_key:${KEY}`);
    expect(of('mcp', KEY)).toBe(`api_key:${KEY}`);
    expect(of('agent', AGENT)).toBe(`agent:${AGENT}`);
    expect(of('webhook', WEBHOOK)).toBe(`webhook:${WEBHOOK}`);
    expect(of('channel', WEBHOOK)).toBe(`channel:${WEBHOOK}`);
    expect(of('channel', 'usr_01h455vb4pex5vsknk084sn02q')).toBe(
      'channel:usr_01h455vb4pex5vsknk084sn02q',
    );
    expect(of('human', 'usr_01h455vb4pex5vsknk084sn02q')).toBeNull();
    expect(of('flow', 'flw_01h455vb4pex5vsknk084sn02q')).toBeNull();
    expect(of('schedule')).toBeNull();
    expect(of('api')).toBeNull();
  });
});
