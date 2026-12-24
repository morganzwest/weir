// Which authenticator setup view a request gets (D-36, D-137). Pure, so it is unit tested.

export type SetupView = 'sign-in' | 'enabled' | 'setup';

/**
 * Signed out always goes to sign-in. Two-factor already on shows "Two-factor is on", except in
 * the render that follows a server action: confirming the first code turns two-factor on inside
 * that action, and the setup flow must stay mounted so step 2 can show the recovery codes.
 */
export function setupView(input: {
  signedIn: boolean;
  twoFactorEnabled: boolean;
  afterAction: boolean;
}): SetupView {
  if (!input.signedIn) return 'sign-in';
  if (input.twoFactorEnabled && !input.afterAction) return 'enabled';
  return 'setup';
}
