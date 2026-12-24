// D-258: a Jev's "matches pattern" conditions run with a time limit. Patterns are checked when the
// rules are saved (no backreferences, lookaround or nested variable repetition), and the input is
// cut to 1,000 characters; this is the last guard, so a pattern that still backtracks badly stops
// the test after a few milliseconds and counts as not matching, instead of blocking the worker.
// node:vm interrupts the running script, including the regular expression it calls.
//
// The limit is wall-clock time, so a pause of the worker (garbage collection, a busy host) can use
// it up for an ordinary pattern. A test that runs out is therefore tried once more before it counts
// as not matching: a pause rarely repeats, a pattern that backtracks always does. One turn stops
// testing patterns after a few timeouts, so a bad rule set costs a turn at most a fraction of a
// second.

import { type Context, createContext, Script } from 'node:vm';
import type { PatternTest } from '@weir/schemas';

/** How long one pattern test may run. */
const JEV_PATTERN_TIMEOUT_MS = 50;
/** Timeouts one turn may spend; after them every pattern test counts as not matching. */
const JEV_PATTERN_TURN_TIMEOUTS = 4;

const TEST = new Script('re.test(s)');

// One context for the process: tests are synchronous, so turns never share it at the same time.
let shared: (Context & { re: RegExp | null; s: string }) | null = null;
const sandbox = () => {
  shared ??= createContext({ re: null, s: '' }) as Context & { re: RegExp | null; s: string };
  return shared;
};

// The error may come from the context's realm, so `instanceof Error` cannot be relied on.
const isTimeout = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  (error as { code?: unknown }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';

/** One test; null when it ran past `timeoutMs`. */
function runOnce(pattern: RegExp, text: string, timeoutMs: number): boolean | null {
  const context = sandbox();
  context.re = pattern;
  context.s = text;
  try {
    return TEST.runInContext(context, { timeout: timeoutMs }) === true;
  } catch (error) {
    if (isTimeout(error)) return null;
    throw error;
  } finally {
    context.re = null;
    context.s = '';
  }
}

/**
 * A PatternTest for one turn: answers null when a test runs past `timeoutMs` twice, and for every
 * test once the turn has spent `turnTimeouts` timeouts.
 */
export function timedPatternTest(
  timeoutMs: number = JEV_PATTERN_TIMEOUT_MS,
  turnTimeouts: number = JEV_PATTERN_TURN_TIMEOUTS,
): PatternTest {
  let timeouts = 0;
  return (pattern, text) => {
    for (let attempt = 0; attempt < 2 && timeouts < turnTimeouts; attempt += 1) {
      const result = runOnce(pattern, text, timeoutMs);
      if (result !== null) return result;
      timeouts += 1;
    }
    return null;
  };
}
