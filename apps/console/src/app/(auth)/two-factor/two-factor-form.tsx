'use client';

// The code screen after a password sign-in (prototype auth.md §4, D-04, D-137): six digit boxes
// that submit on the sixth digit, or a recovery code; "Trust this device for 30 days" (checked by
// default); back to sign-in. Too many wrong codes or an expired challenge go back to sign-in.

import { AUTH_COPY, twoFactorChallengeSchema } from '@weir/schemas';
import { Button, Checkbox, Input, Label } from '@weir/ui';
import { Lock } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { verifyTwoFactorAction } from '../../../actions/two-factor';
import {
  AUTH_BUTTON,
  AUTH_QUIET_LINK,
  AuthHeading,
  AuthIcon,
  AuthStep,
  FormError,
  isNextRedirect,
  SubmitButton,
} from '../_components/fields';
import { OtpInput } from '../_components/otp-input';

type Mode = 'totp' | 'recovery';

export function TwoFactorForm({
  next,
  email,
}: {
  next?: string | undefined;
  /** The account the pending challenge is for; never taken from the URL. */
  email?: string | undefined;
}) {
  const [mode, setMode] = useState<Mode>('totp');
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState('');
  const [trustDevice, setTrustDevice] = useState(true);
  const [error, setError] = useState<string>();
  const [formError, setFormError] = useState<string>();
  const [restart, setRestart] = useState(false);
  const [busy, setBusy] = useState(false);
  // Bumped after a wrong code: focus returns to the code once the form is enabled again.
  const [refocus, setRefocus] = useState(0);
  const recoveryRef = useRef<HTMLInputElement>(null);
  const id = useId();
  const errorId = `${id}-error`;
  const trustId = `${id}-trust`;

  useEffect(() => {
    if (mode === 'recovery') recoveryRef.current?.focus();
  }, [mode]);

  useEffect(() => {
    if (refocus === 0 || busy || mode !== 'recovery') return;
    recoveryRef.current?.focus();
    recoveryRef.current?.select();
  }, [refocus, busy, mode]);

  async function submit(value: string) {
    if (busy) return;
    const parsed = twoFactorChallengeSchema.safeParse({ mode, code: value, trustDevice });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? AUTH_COPY.otpIncomplete);
      return;
    }
    setError(undefined);
    setFormError(undefined);
    setBusy(true);
    try {
      // Redirects on success.
      const result = await verifyTwoFactorAction(parsed.data, next);
      if (result && !result.ok) {
        setError(result.fieldErrors?.code);
        setFormError(result.formError);
        setRestart(result.restart === true);
        if (result.fieldErrors?.code) {
          if (mode === 'totp') setCode('');
          setRefocus((n) => n + 1);
        }
      }
    } catch (caught) {
      if (isNextRedirect(caught)) throw caught;
      setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit(mode === 'totp' ? code : recovery);
  }

  function switchMode() {
    setMode((m) => (m === 'totp' ? 'recovery' : 'totp'));
    setError(undefined);
    setFormError(undefined);
  }

  if (restart) {
    return (
      <AuthStep>
        <AuthHeading title="Check your authenticator" />
        <FormError message={formError} />
        <Button asChild size="lg" className={AUTH_BUTTON}>
          <Link href="/sign-in">Back to sign in</Link>
        </Button>
      </AuthStep>
    );
  }

  return (
    <AuthStep>
      <AuthIcon>
        <Lock aria-hidden="true" />
      </AuthIcon>
      <AuthHeading
        title="Check your authenticator"
        subtitle={
          mode === 'totp'
            ? `Enter the 6-digit code for ${email ?? 'your account'}.`
            : 'Enter one of the recovery codes you saved when you set up two-factor.'
        }
      />
      <FormError message={formError} />
      <form noValidate onSubmit={onSubmit}>
        {mode === 'totp' ? (
          <div className="mb-[22px] space-y-2">
            <OtpInput
              value={code}
              onChange={(value) => {
                setCode(value);
                setError(undefined);
              }}
              onComplete={(value) => void submit(value)}
              invalid={Boolean(error)}
              describedBy={error ? errorId : undefined}
              autoFocus
              disabled={busy}
              focusKey={refocus}
            />
            {error ? (
              <p id={errorId} role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="mb-[18px] flex flex-col gap-2">
            <Label htmlFor={`${id}-recovery`} className="font-semibold text-sm">
              Recovery code
            </Label>
            <Input
              ref={recoveryRef}
              id={`${id}-recovery`}
              name="code"
              className="wa-input wa-mono"
              placeholder="xxxxx-xxxxx"
              autoComplete="one-time-code"
              spellCheck={false}
              value={recovery}
              onChange={(event) => {
                setRecovery(event.target.value);
                setError(undefined);
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
            />
            {error ? (
              <p id={errorId} role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            ) : null}
          </div>
        )}
        <div className="mb-[22px] flex items-center gap-2">
          <Checkbox
            id={trustId}
            checked={trustDevice}
            onCheckedChange={(value) => setTrustDevice(value === true)}
          />
          <Label htmlFor={trustId} className="font-normal">
            Trust this device for 30 days
          </Label>
        </div>
        <SubmitButton busy={busy} busyLabel="Verifying…">
          Verify
        </SubmitButton>
      </form>
      <div className="mt-[22px] flex flex-wrap items-center justify-between gap-2.5">
        <button type="button" onClick={switchMode} className={`${AUTH_QUIET_LINK} cursor-pointer`}>
          {mode === 'totp' ? 'Use a recovery code' : 'Use authenticator code'}
        </button>
        <Link href="/sign-in" className={AUTH_QUIET_LINK}>
          Back to sign in
        </Link>
      </div>
    </AuthStep>
  );
}
