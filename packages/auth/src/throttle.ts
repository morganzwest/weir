// Abuse limits for the identity endpoints (D-04, D-83). Fixed windows counted in Postgres
// (`auth_throttles`), so limits hold across restarts and every web instance. Counter keys are
// HMAC-SHA256 digests of the limited subject, so the table never stores an email or IP address.

import { createHmac } from 'node:crypto';

export interface Limit {
  max: number;
  windowSeconds: number;
}

/** Limits from D-04 (sign-in) and D-83 (everything else). */
export const AUTH_LIMITS = {
  /** Failed sign-ins per email and IP (D-04). */
  signInEmailIp: { max: 5, windowSeconds: 15 * 60 },
  /** Failed sign-ins per IP (D-04). */
  signInIp: { max: 30, windowSeconds: 15 * 60 },
  /** Sign-up attempts per IP (D-83). */
  signUpIp: { max: 10, windowSeconds: 60 * 60 },
  /** Password reset emails per email address (D-83). */
  resetEmail: { max: 5, windowSeconds: 60 * 60 },
  /** Password reset requests per IP (D-83). */
  resetIp: { max: 30, windowSeconds: 60 * 60 },
  /** Verification emails per email address (D-03: 5 per hour). */
  verificationEmail: { max: 5, windowSeconds: 60 * 60 },
} as const satisfies Record<string, Limit>;

export type LimitName = keyof typeof AUTH_LIMITS;

/** Where counters live. Postgres in production (@weir/db/auth); a map in unit tests. */
export interface ThrottleStore {
  hit(key: string, windowSeconds: number): Promise<number>;
  peek(key: string, windowSeconds: number): Promise<number>;
  /** Gives back one attempt recorded in the current window (never below zero). */
  release(key: string, windowSeconds: number): Promise<void>;
  reset(key: string): Promise<void>;
}

export interface Throttle {
  /** True when the subject has used up the limit (without recording an attempt). */
  isLimited(name: LimitName, ...subject: string[]): Promise<boolean>;
  /** Records an attempt; true when this attempt is over the limit. */
  hit(name: LimitName, ...subject: string[]): Promise<boolean>;
  /** Gives back an attempt recorded by `hit` (a reservation that turned out not to count). */
  release(name: LimitName, ...subject: string[]): Promise<void>;
  reset(name: LimitName, ...subject: string[]): Promise<void>;
}

/** Normalises subject parts so `Morgan@X` and `morgan@x ` share a counter. */
const normalise = (part: string) => part.trim().toLowerCase();

/** `<limit>:<hex hmac>` for a subject. Deterministic for a given secret. */
export function throttleKey(secret: string, name: LimitName, subject: readonly string[]): string {
  const digest = createHmac('sha256', `weir-throttle:${secret}`)
    .update([name, ...subject.map(normalise)].join('\n'))
    .digest('hex');
  return `${name}:${digest}`;
}

export function createThrottle(store: ThrottleStore, secret: string): Throttle {
  return {
    async isLimited(name, ...subject) {
      const limit = AUTH_LIMITS[name];
      const count = await store.peek(throttleKey(secret, name, subject), limit.windowSeconds);
      return count >= limit.max;
    },
    async hit(name, ...subject) {
      const limit = AUTH_LIMITS[name];
      const count = await store.hit(throttleKey(secret, name, subject), limit.windowSeconds);
      return count > limit.max;
    },
    async release(name, ...subject) {
      const limit = AUTH_LIMITS[name];
      await store.release(throttleKey(secret, name, subject), limit.windowSeconds);
    },
    async reset(name, ...subject) {
      await store.reset(throttleKey(secret, name, subject));
    },
  };
}

/** In-memory store with an injectable clock, for tests. */
export function createMemoryThrottleStore(now: () => number = Date.now): ThrottleStore {
  const rows = new Map<string, { count: number; startedAt: number }>();
  const live = (key: string, windowSeconds: number) => {
    const row = rows.get(key);
    return row && now() - row.startedAt < windowSeconds * 1000 ? row : undefined;
  };
  return {
    async hit(key, windowSeconds) {
      const row = live(key, windowSeconds);
      const next = row ? { ...row, count: row.count + 1 } : { count: 1, startedAt: now() };
      rows.set(key, next);
      return next.count;
    },
    async peek(key, windowSeconds) {
      return live(key, windowSeconds)?.count ?? 0;
    },
    async release(key, windowSeconds) {
      const row = live(key, windowSeconds);
      if (row) rows.set(key, { ...row, count: Math.max(row.count - 1, 0) });
    },
    async reset(key) {
      rows.delete(key);
    },
  };
}

/**
 * The client IP as seen by our reverse proxy: the last `X-Forwarded-For` hop, which Caddy appends
 * and the client cannot forge (anything a client sends is to its left), else `X-Real-IP`, else
 * `unknown`.
 */
export function clientIp(headers: Headers | undefined): string {
  const forwarded = headers?.get('x-forwarded-for');
  const last = forwarded?.split(',').at(-1)?.trim();
  if (last) return last;
  return headers?.get('x-real-ip')?.trim() || 'unknown';
}
