// The sign-out confirmation's description (auth.md §5, D-188, superseding D-84's line). It names the
// authenticator only when the person has one; passkey and SSO users may have no password at all.

export function signOutDescription(hasAuthenticator: boolean): string {
  return hasAuthenticator
    ? 'You will need your password and authenticator code to sign back in.'
    : 'You will need to sign in again to continue.';
}
