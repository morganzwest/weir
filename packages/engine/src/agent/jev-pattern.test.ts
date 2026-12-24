import { evaluateJevRules, jevRulesSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { timedPatternTest } from './jev-pattern';

// D-258: the engine's last guard against a pattern that backtracks badly.

describe('timedPatternTest', () => {
  it('answers like RegExp.test for ordinary patterns', () => {
    const test = timedPatternTest();
    expect(test(/^RM-\d{3}$/u, 'RM-204')).toBe(true);
    expect(test(/^RM-\d{3}$/u, 'RM-2040')).toBe(false);
  });

  it('stops a catastrophic pattern and answers null', () => {
    // A limit well above a scheduling pause of a busy test machine (the full check runs every
    // suite at once); the catastrophic pattern below backtracks for far longer than that.
    const test = timedPatternTest(200);
    // `(a+)+$` is refused on save; it stands in for a pattern the static check missed.
    expect(test(/(a+)+$/u, `${'a'.repeat(40)}!`)).toBeNull();
    // The tester stays usable afterwards.
    expect(test(/a/u, 'a')).toBe(true);
  });

  it('stops testing patterns in a turn once it has spent its timeouts', () => {
    // Each catastrophic test is tried twice, so two of them spend a budget of four timeouts.
    const test = timedPatternTest(200, 4);
    const slow = `${'a'.repeat(40)}!`;
    expect(test(/(a+)+$/u, slow)).toBeNull();
    expect(test(/(a+)+$/u, slow)).toBeNull();
    const started = performance.now();
    // Even an ordinary pattern now counts as not matching, without running.
    expect(test(/a/u, 'a')).toBeNull();
    // Below one 200 ms timeout: it did not run (a pattern that ran would answer true).
    expect(performance.now() - started).toBeLessThan(200);
    // A new turn starts with a fresh budget.
    expect(timedPatternTest(200, 4)(/a/u, 'a')).toBe(true);
  });

  it('makes a pattern that runs too long count as not matching, with a warning', () => {
    const rules = jevRulesSchema.parse({
      rules: [
        {
          id: 'r1',
          name: 'Room code',
          match: 'all',
          conditions: [{ field: 'code', op: 'matches', value: '^[a-z]+$' }],
          action: { kind: 'nothing' },
        },
      ],
      otherwise: null,
    });
    const slow = () => null;
    const result = evaluateJevRules(rules, { name: 'x.y', data: { code: 'abc' } }, { test: slow });
    expect(result.action).toBeNull();
    expect(result.match.warnings).toEqual(['pattern took too long on data.code']);
  });
});
