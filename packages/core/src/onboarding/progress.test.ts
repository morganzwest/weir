import { describe, expect, it } from 'vitest';
import {
  deriveSetupProgress,
  NO_SETUP_PREFERENCES,
  parseSkippedSteps,
  SETUP_STEP_KEYS,
  type SetupFacts,
  type SetupStepKey,
} from './progress';

const none = Object.fromEntries(SETUP_STEP_KEYS.map((k) => [k, false])) as SetupFacts;
const only = (...keys: SetupStepKey[]): SetupFacts =>
  ({ ...none, ...Object.fromEntries(keys.map((k) => [k, true])) }) as SetupFacts;

describe('deriveSetupProgress', () => {
  it('starts with every step ready and the first one next', () => {
    const p = deriveSetupProgress(none, NO_SETUP_PREFERENCES);
    expect(p.steps.map((s) => s.state)).toEqual(Array(8).fill('ready'));
    expect(p).toMatchObject({ done: 0, total: 8, complete: false, next: 'provider' });
  });

  it.each(SETUP_STEP_KEYS)('counts %s as done from its own fact only', (key) => {
    const p = deriveSetupProgress(only(key), NO_SETUP_PREFERENCES);
    expect(p.done).toBe(1);
    expect(p.steps.find((s) => s.key === key)?.state).toBe('done');
    expect(p.steps.filter((s) => s.state === 'done')).toHaveLength(1);
  });

  it('marks optional steps and lets them stay undone when the guide is complete', () => {
    const p = deriveSetupProgress(
      only('provider', 'knowledge', 'contract', 'agent', 'flow', 'try'),
      NO_SETUP_PREFERENCES,
    );
    expect(p.steps.filter((s) => s.optional).map((s) => s.key)).toEqual(['systems', 'team']);
    expect(p).toMatchObject({ complete: true, done: 6, next: 'systems' });
  });

  it('is not complete while a required step is only skipped', () => {
    const p = deriveSetupProgress(only('provider', 'contract', 'agent', 'flow', 'try'), {
      ...NO_SETUP_PREFERENCES,
      skipped: ['knowledge'],
    });
    expect(p.complete).toBe(false);
    expect(p.steps[1]?.state).toBe('skipped');
  });

  it('moves past skipped steps for next, and back to them once nothing else is ready', () => {
    const skipped = { ...NO_SETUP_PREFERENCES, skipped: ['provider', 'knowledge'] as const };
    expect(deriveSetupProgress(none, { ...skipped, skipped: [...skipped.skipped] }).next).toBe(
      'systems',
    );
    const rest = only('systems', 'contract', 'agent', 'flow', 'try', 'team');
    expect(deriveSetupProgress(rest, { ...skipped, skipped: [...skipped.skipped] }).next).toBe(
      'provider',
    );
    expect(deriveSetupProgress(only(...SETUP_STEP_KEYS), NO_SETUP_PREFERENCES).next).toBeNull();
  });

  it('shows done over skipped when a skipped step gets done elsewhere', () => {
    const p = deriveSetupProgress(only('provider'), {
      ...NO_SETUP_PREFERENCES,
      skipped: ['provider'],
    });
    expect(p.steps[0]?.state).toBe('done');
  });

  it('passes the welcome and hidden choices through', () => {
    const p = deriveSetupProgress(none, { welcomeSeen: true, guideHidden: true, skipped: [] });
    expect(p).toMatchObject({ welcomeSeen: true, guideHidden: true });
  });
});

describe('parseSkippedSteps', () => {
  it('keeps known steps in guide order and drops the rest', () => {
    expect(parseSkippedSteps(['team', 'nope', 'provider'])).toEqual(['provider', 'team']);
  });
});
