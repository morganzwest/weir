// Rate limits of the HTTP API's non-publishing routes (SPEC §8, D-192): runs, events, approvals and
// the ledger. Publishing routes (POST /v1/events, /v1/contracts/{name}, webhooks) are limited by
// the gateway's Rate limit check in Postgres (D-131); these reads only read, so an in-process token
// bucket per API key is enough and costs no database round trip. Ledger verification recomputes
// the whole hash chain, so it has its own, much smaller bucket per workspace.
//
// Every limited response carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`
// (seconds until the bucket is full), like the gateway's; a refusal is 429 `rate_limited` with
// `Retry-After`. Buckets are per process: the single-host deployment (SPEC §7.1) runs one api.

import { RateLimited } from '@weir/schemas';
import type { FastifyReply } from 'fastify';

export interface BucketSpec {
  /** Most tokens the bucket holds; it refills continuously over `windowSeconds`. */
  limit: number;
  windowSeconds: number;
}

/** D-192 limits. */
export const READ_RATE_LIMITS = {
  /** Reads per API key: 300 a minute (5 a second sustained, bursts up to 300). */
  read: { limit: 300, windowSeconds: 60 },
  /** Ledger verifications per workspace: 6 an hour. */
  verify: { limit: 6, windowSeconds: 3_600 },
} as const satisfies Record<string, BucketSpec>;

export type ReadRateLimitKind = keyof typeof READ_RATE_LIMITS;

export interface BucketResult {
  granted: boolean;
  limit: number;
  /** Whole tokens left after this request. */
  remaining: number;
  /** Whole seconds until the bucket is full again. */
  resetSeconds: number;
  /** Whole seconds, at least 1, until the next token (refusals only). */
  retryAfter: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

const wholeSeconds = (seconds: number) => Math.max(0, Math.ceil(seconds - 1e-9));

/** Token buckets keyed by string, on an injected clock. Oldest buckets are dropped past `maxKeys`. */
export class TokenBuckets {
  readonly #buckets = new Map<string, Bucket>();

  constructor(
    private readonly now: () => Date,
    private readonly maxKeys = 50_000,
  ) {}

  take(key: string, spec: BucketSpec): BucketResult {
    const at = this.now().getTime();
    const rate = spec.limit / spec.windowSeconds;
    const stored = this.#buckets.get(key);
    const tokens = stored
      ? Math.min(spec.limit, stored.tokens + (Math.max(0, at - stored.at) / 1000) * rate)
      : spec.limit;
    const granted = tokens >= 1;
    const after = granted ? tokens - 1 : tokens;
    // Re-insert so the map's order is least recently used first.
    this.#buckets.delete(key);
    this.#buckets.set(key, { tokens: after, at });
    if (this.#buckets.size > this.maxKeys) {
      const oldest = this.#buckets.keys().next().value;
      if (oldest !== undefined) this.#buckets.delete(oldest);
    }
    return {
      granted,
      limit: spec.limit,
      remaining: Math.floor(after),
      resetSeconds: wholeSeconds((spec.limit - after) / rate),
      retryAfter: Math.max(1, wholeSeconds((1 - after) / rate)),
    };
  }
}

/** D-192 copy. */
const READ_RATE_LIMIT_COPY = {
  read: (seconds: number) =>
    `This API key made too many requests. Wait ${seconds} ${seconds === 1 ? 'second' : 'seconds'} and try again.`,
  verify: (seconds: number) => {
    const minutes = Math.ceil(seconds / 60);
    return `The ledger of this workspace can be verified ${READ_RATE_LIMITS.verify.limit} times an hour. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
  },
} as const;

/**
 * Takes a token for `kind` and sets the `RateLimit-*` headers, or throws 429 RateLimited (the
 * error handler adds `Retry-After`).
 */
export function enforceReadRateLimit(
  buckets: TokenBuckets,
  reply: FastifyReply,
  kind: ReadRateLimitKind,
  subject: { keyId: string; workspaceId: string },
): void {
  const bucketKey = kind === 'verify' ? `verify:${subject.workspaceId}` : `read:${subject.keyId}`;
  const result = buckets.take(bucketKey, READ_RATE_LIMITS[kind]);
  reply.header('ratelimit-limit', String(result.limit));
  reply.header('ratelimit-remaining', String(result.remaining));
  reply.header('ratelimit-reset', String(result.resetSeconds));
  if (!result.granted) {
    throw new RateLimited(READ_RATE_LIMIT_COPY[kind](result.retryAfter), [], result.retryAfter);
  }
}
