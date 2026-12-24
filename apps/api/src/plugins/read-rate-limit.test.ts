import { RateLimited } from '@weir/schemas';
import type { FastifyReply } from 'fastify';
import { describe, expect, it } from 'vitest';
import { enforceReadRateLimit, READ_RATE_LIMITS, TokenBuckets } from './read-rate-limit';

function fakeClock(start = Date.parse('2026-12-06T10:00:00Z')) {
  let at = start;
  return {
    now: () => new Date(at),
    advance: (ms: number) => {
      at += ms;
    },
  };
}

function fakeReply() {
  const headers: Record<string, string> = {};
  const reply = {
    header: (name: string, value: string) => {
      headers[name] = value;
      return reply;
    },
  };
  return { reply: reply as unknown as FastifyReply, headers };
}

describe('TokenBuckets (D-192)', () => {
  it('grants up to the limit, then refuses with the seconds until the next token', () => {
    const clock = fakeClock();
    const buckets = new TokenBuckets(clock.now);
    const spec = { limit: 3, windowSeconds: 60 };
    expect(buckets.take('k', spec)).toMatchObject({ granted: true, remaining: 2, limit: 3 });
    buckets.take('k', spec);
    expect(buckets.take('k', spec)).toMatchObject({
      granted: true,
      remaining: 0,
      resetSeconds: 60,
    });
    expect(buckets.take('k', spec)).toMatchObject({ granted: false, remaining: 0, retryAfter: 20 });
    clock.advance(20_000);
    expect(buckets.take('k', spec)).toMatchObject({ granted: true, remaining: 0 });
  });

  it('keeps buckets apart and forgets the least recently used past its cap', () => {
    const clock = fakeClock();
    const buckets = new TokenBuckets(clock.now, 2);
    const spec = { limit: 1, windowSeconds: 60 };
    buckets.take('a', spec);
    expect(buckets.take('b', spec).granted).toBe(true);
    buckets.take('c', spec);
    // `a` was dropped, so it starts full again.
    expect(buckets.take('a', spec).granted).toBe(true);
  });
});

describe('enforceReadRateLimit', () => {
  const subject = { keyId: 'key_1', workspaceId: 'ws_1' };

  it('sets the RateLimit headers on every limited response', () => {
    const buckets = new TokenBuckets(fakeClock().now);
    const { reply, headers } = fakeReply();
    enforceReadRateLimit(buckets, reply, 'read', subject);
    expect(headers).toEqual({
      'ratelimit-limit': '300',
      'ratelimit-remaining': '299',
      'ratelimit-reset': '1',
    });
  });

  it('allows 6 ledger verifications an hour per workspace, then answers 429', () => {
    const buckets = new TokenBuckets(fakeClock().now);
    for (let i = 0; i < READ_RATE_LIMITS.verify.limit; i += 1) {
      enforceReadRateLimit(buckets, fakeReply().reply, 'verify', subject);
    }
    // Another key of the same workspace shares the bucket.
    const refused = (() => {
      try {
        enforceReadRateLimit(buckets, fakeReply().reply, 'verify', { ...subject, keyId: 'key_2' });
      } catch (error) {
        return error;
      }
      return null;
    })();
    expect(refused).toBeInstanceOf(RateLimited);
    expect((refused as RateLimited).retryAfter).toBe(600);
    expect((refused as RateLimited).detail).toBe(
      'The ledger of this workspace can be verified 6 times an hour. Try again in 10 minutes.',
    );
    // Reads of the same key are unaffected.
    expect(() => enforceReadRateLimit(buckets, fakeReply().reply, 'read', subject)).not.toThrow();
  });
});
