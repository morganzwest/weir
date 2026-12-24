'use client';

// "Use a passkey" on the sign-in page (prototype auth.md §3, D-AUTH, FR-11, D-37, D-160): a discoverable
// credential ceremony with no email typed, user verification required, and no code screen after
// it. Options and verification run in server actions; the browser runs the WebAuthn call.

import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { AUTH_COPY } from '@weir/schemas';
import { Button } from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { passkeySignInOptionsAction, verifyPasskeySignInAction } from '../../../actions/passkeys';
import { KeyIcon } from '../_components/auth-icons';
import { AUTH_BUTTON_OUTLINE, isNextRedirect } from '../_components/fields';

/** WebAuthn errors the person caused (cancel, timeout) rather than the server. */
function isCancelled(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'NotAllowedError' || name === 'AbortError';
}

export function PasskeySignIn({
  next,
  onError,
}: {
  next?: string | undefined;
  /** Shown in the form's error alert; undefined clears it. */
  onError: (message: string | undefined) => void;
}) {
  const [busy, setBusy] = useState(false);

  async function signIn() {
    if (busy) return;
    onError(undefined);
    if (!browserSupportsWebAuthn()) {
      onError(AUTH_COPY.passkeyUnsupported);
      return;
    }
    setBusy(true);
    try {
      const options = await passkeySignInOptionsAction();
      if (!options.ok) {
        onError(options.formError);
        return;
      }
      let response: unknown;
      try {
        response = await startAuthentication({
          // biome-ignore lint/suspicious/noExplicitAny: the server's options are the library's JSON shape.
          optionsJSON: options.options as any,
        });
      } catch (error) {
        onError(isCancelled(error) ? AUTH_COPY.passkeyCancelled : AUTH_COPY.passkeyFailed);
        return;
      }
      // Redirects on success.
      const result = await verifyPasskeySignInAction({ response }, next);
      if (result && !result.ok) onError(result.formError);
    } catch (error) {
      if (isNextRedirect(error)) throw error;
      onError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="lg"
      className={AUTH_BUTTON_OUTLINE}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={() => void signIn()}
    >
      {busy ? <Loader2 className="size-5 animate-spin" aria-hidden="true" /> : <KeyIcon />}
      Use a passkey
    </Button>
  );
}
