import { describe, expect, it } from 'vitest';
import { setupView } from './setup-view';

describe('setupView', () => {
  it('sends a signed-out visitor to sign-in, also after a server action', () => {
    expect(setupView({ signedIn: false, twoFactorEnabled: false, afterAction: false })).toBe(
      'sign-in',
    );
    expect(setupView({ signedIn: false, twoFactorEnabled: false, afterAction: true })).toBe(
      'sign-in',
    );
  });

  it('shows "Two-factor is on" when it is already enabled', () => {
    expect(setupView({ signedIn: true, twoFactorEnabled: true, afterAction: false })).toBe(
      'enabled',
    );
  });

  it('keeps the setup flow mounted after the action that turned two-factor on', () => {
    expect(setupView({ signedIn: true, twoFactorEnabled: true, afterAction: true })).toBe('setup');
  });

  it('shows the setup flow to a signed-in user without two-factor', () => {
    expect(setupView({ signedIn: true, twoFactorEnabled: false, afterAction: false })).toBe(
      'setup',
    );
    expect(setupView({ signedIn: true, twoFactorEnabled: false, afterAction: true })).toBe('setup');
  });
});
