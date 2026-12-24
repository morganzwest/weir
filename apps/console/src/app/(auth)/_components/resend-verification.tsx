'use client';

import { Button } from '@weir/ui';
import { type ReactNode, useEffect, useState } from 'react';
import { resendVerificationAction } from '../../../actions/auth';
import { AUTH_BUTTON_OUTLINE } from './fields';

const COOLDOWN_SECONDS = 60;

/**
 * "Resend email", available 60 seconds after the last send (D-03, D-84). `children` (such as
 * "Back to sign in") stack 12 px below it; the status line sits under both and reserves no gap.
 */
export function ResendVerification({ email, children }: { email: string; children?: ReactNode }) {
  const [wait, setWait] = useState(COOLDOWN_SECONDS);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  async function resend() {
    setBusy(true);
    setMessage(undefined);
    try {
      const result = await resendVerificationAction({ email });
      setMessage(result.ok ? `We’ve sent another link to ${email}.` : result.formError);
      setWait(COOLDOWN_SECONDS);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="flex flex-col gap-3">
        <Button
          type="button"
          variant="outline"
          size="lg"
          className={AUTH_BUTTON_OUTLINE}
          disabled={busy || wait > 0}
          onClick={resend}
        >
          {wait > 0 ? `Resend email in ${wait}s` : 'Resend email'}
        </Button>
        {children}
      </div>
      <p role="status" aria-live="polite" className="mt-3 text-[var(--wa-muted)] text-sm">
        {message}
      </p>
    </div>
  );
}
