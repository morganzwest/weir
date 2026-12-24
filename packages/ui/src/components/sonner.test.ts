import { describe, expect, it } from 'vitest';
import { TOAST_ACTION_MS, withActionDuration } from './sonner';

describe('withActionDuration (prototype §3.9)', () => {
  const action = { label: 'View run', onClick: () => {} };

  it('keeps an action toast up for 7 s unless the caller chose a duration', () => {
    expect(withActionDuration({ action })?.duration).toBe(TOAST_ACTION_MS);
    expect(withActionDuration({ action, duration: 2000 })?.duration).toBe(2000);
  });

  it('leaves toasts without an action to the 4.2 s default', () => {
    expect(withActionDuration({ description: 'Saved' })).toEqual({ description: 'Saved' });
    expect(withActionDuration()).toBeUndefined();
  });
});
