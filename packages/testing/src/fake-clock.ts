// Deterministic clock for tests (CONVENTIONS §7: engine code takes time from an injected clock).

export interface FakeClock {
  /** The current fake time. Returns a new Date each call. */
  now(): Date;
  /** The current fake time in milliseconds since the Unix epoch. */
  nowMs(): number;
  /** Moves time forward by `ms` milliseconds (must be zero or more). */
  advance(ms: number): void;
  /** Jumps to an absolute time, forwards or backwards. */
  set(time: Date | string | number): void;
}

const DEFAULT_START = '2026-01-01T09:00:00.000Z';

function toMs(time: Date | string | number): number {
  const ms = new Date(time).getTime();
  if (Number.isNaN(ms)) {
    throw new RangeError('Fake clock time must be a valid date.');
  }
  return ms;
}

/** Creates a clock frozen at `start` (default 2026-01-01T09:00:00Z) that moves only when told. */
export function createFakeClock(start: Date | string | number = DEFAULT_START): FakeClock {
  let current = toMs(start);
  return {
    now: () => new Date(current),
    nowMs: () => current,
    advance: (ms) => {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new RangeError('Fake clock can only advance by a finite, non-negative duration.');
      }
      current += ms;
    },
    set: (time) => {
      current = toMs(time);
    },
  };
}
