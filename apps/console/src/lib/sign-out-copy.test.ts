import { describe, expect, it } from 'vitest';
import { signOutDescription } from './sign-out-copy';

describe('signOutDescription (D-188)', () => {
  it('names the authenticator only for people who have one', () => {
    expect(signOutDescription(true)).toBe(
      'You will need your password and authenticator code to sign back in.',
    );
    expect(signOutDescription(false)).toBe('You will need to sign in again to continue.');
  });
});
