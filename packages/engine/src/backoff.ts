// Retry backoff (SPEC FR-72, D-104): exponential from 1 s (1, 2, 4, 8 … s), capped at 5 minutes,
// with ±20% jitter from the injected random source (CONVENTIONS §7), and never above the cap.

const BASE_RETRY_DELAY_MS = 1_000;
export const MAX_RETRY_DELAY_MS = 5 * 60_000;
const JITTER = 0.2;

/**
 * Milliseconds to wait before the next attempt, after `failedAttempt` (1-based, counted within the
 * current retry series) failed. `random` returns a number in [0, 1).
 */
export function retryDelayMs(failedAttempt: number, random: () => number): number {
  const exponent = Math.max(0, Math.min(30, Math.floor(failedAttempt) - 1));
  const base = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** exponent);
  const r = random();
  const unit = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  const factor = 1 - JITTER + 2 * JITTER * unit;
  return Math.round(Math.min(MAX_RETRY_DELAY_MS, base * factor));
}
