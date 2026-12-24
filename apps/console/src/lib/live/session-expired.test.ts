import { describe, expect, it } from 'vitest';
import { expiredSignInPath } from './session-expired';

describe('expiredSignInPath (D-189)', () => {
  it('returns to the current page after signing in again', () => {
    expect(expiredSignInPath('/nqg/ws_1/runs/run_1?tab=steps')).toBe(
      `/sign-in?expired=1&next=${encodeURIComponent('/nqg/ws_1/runs/run_1?tab=steps')}`,
    );
  });

  it('never carries an unsafe path', () => {
    expect(expiredSignInPath('//evil.example')).toBe('/sign-in?expired=1');
    expect(expiredSignInPath('/')).toBe('/sign-in?expired=1');
  });
});
