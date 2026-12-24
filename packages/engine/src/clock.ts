// Production time and randomness for the engine (CONVENTIONS §7). Engine code never reads the
// system clock or Math.random() itself: apps/engine passes these in, tests pass fakes.

import { randomInt } from 'node:crypto';
import type { Clock, Random } from './types';

export const systemClock: Clock = { now: () => new Date() };

/** Uniform in [0, 1) from the CSPRNG; only used for retry jitter. */
export const systemRandom: Random = () => randomInt(0, 2 ** 32) / 2 ** 32;

/** The shortest sleep before a job that fired early (by our clock) runs again. */
export const EARLY_JOB_FLOOR_MS = 1_000;

/**
 * When a job that fired before `due` should run again: `due`, but never sooner than
 * {@link EARLY_JOB_FLOOR_MS} after `now`. The queue fires on the database clock and the engine
 * decides on its own, so a skew between them would otherwise reschedule the job in a tight loop.
 */
export function notBefore(due: Date, now: Date): Date {
  return new Date(Math.max(due.getTime(), now.getTime() + EARLY_JOB_FLOOR_MS));
}
