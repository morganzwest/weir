'use client';

import { AUTH_COPY, signInSchema } from '@weir/schemas';
import { Button } from '@weir/ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, type MouseEvent, useEffect, useRef, useState } from 'react';
import { signInAction } from '../../../actions/auth';
import { EnvelopeIcon } from '../_components/auth-icons';
import {
  AUTH_BUTTON_OUTLINE,
  AUTH_LINK,
  AuthDivider,
  AuthHeading,
  AuthIcon,
  AuthStep,
  Field,
  FormError,
  FormNotice,
  formValues,
  isNextRedirect,
  PasswordField,
  SubmitButton,
  useAuthForm,
} from '../_components/fields';
import { ResendVerification } from '../_components/resend-verification';
import { PasskeySignIn } from './passkey-sign-in';
import { SsoButton, SsoStep } from './sso-sign-in';

export function SignInForm({
  defaultEmail,
  next,
  notice,
  error,
}: {
  defaultEmail: string;
  next?: string | undefined;
  notice?: { tone: 'success' | 'info'; message: string } | undefined;
  /** An error to show on arrival, such as a failed SSO sign-in (D-158). */
  error?: string | undefined;
}) {
  const firstField = useRef<HTMLInputElement>(null);
  const passwordField = useRef<HTMLInputElement>(null);
  const router = useRouter();
  // A wrong email or password: retype the password without leaving the form.
  const form = useAuthForm(signInSchema, {
    focusOnFormError: () => {
      passwordField.current?.focus();
      passwordField.current?.select();
    },
  });
  const { setFormError } = form;
  useEffect(() => {
    if (error) setFormError(error);
  }, [error, setFormError]);
  const [unverified, setUnverified] = useState<string>();
  // D-AUTH: single sign-on is a step of this panel, as on the website, not a dialog.
  const [method, setMethod] = useState<'password' | 'sso'>('password');
  const [email, setEmail] = useState(defaultEmail);
  const ssoButton = useRef<HTMLButtonElement>(null);
  const backFromSso = useRef(false);

  // auth.md §6: the reset form starts with the email already typed here.
  function forgotPassword(event: MouseEvent<HTMLAnchorElement>) {
    const email = firstField.current?.value.trim() ?? '';
    if (!email || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    router.push(`/forgot-password?email=${encodeURIComponent(email)}`);
  }

  useEffect(() => {
    if (method !== 'password') return;
    // Back from the SSO step: focus returns to the button that opened it.
    if (backFromSso.current) {
      backFromSso.current = false;
      ssoButton.current?.focus();
      return;
    }
    (defaultEmail ? passwordField : firstField).current?.focus();
  }, [defaultEmail, method]);

  function openSso() {
    setEmail(firstField.current?.value ?? email);
    setFormError(undefined);
    setMethod('sso');
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = form.validate(formValues(event.currentTarget));
    if (!data) return;
    form.setFormError(undefined);
    form.setBusy(true);
    try {
      // Redirects on success.
      const result = await signInAction(data, next);
      if (result && !result.ok) {
        if ('unverified' in result) setUnverified(result.email);
        else form.showServerErrors(result);
      }
    } catch (error) {
      if (isNextRedirect(error)) throw error;
      form.setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      form.setBusy(false);
    }
  }

  if (unverified) {
    return (
      <AuthStep>
        <AuthIcon>
          <EnvelopeIcon />
        </AuthIcon>
        <AuthHeading
          title="Verify your email"
          subtitle={`We’ve sent a link to ${unverified}. Open it to finish setting up, then sign in.`}
        />
        <ResendVerification email={unverified}>
          <Button
            variant="outline"
            size="lg"
            className={AUTH_BUTTON_OUTLINE}
            onClick={() => setUnverified(undefined)}
          >
            Back to sign in
          </Button>
        </ResendVerification>
      </AuthStep>
    );
  }

  if (method === 'sso') {
    return (
      <SsoStep
        next={next}
        defaultEmail={email}
        onBack={(typed) => {
          setEmail(typed);
          backFromSso.current = true;
          setMethod('password');
        }}
      />
    );
  }

  return (
    <AuthStep>
      <AuthHeading title="Sign in to Weir" subtitle="Use your work email to continue." />
      {notice ? <FormNotice tone={notice.tone} message={notice.message} /> : null}
      <FormError ref={form.errorRef} message={form.formError} />
      <form ref={form.formRef} noValidate onChange={form.clearFieldError} onSubmit={onSubmit}>
        <Field
          ref={firstField}
          label="Work email"
          name="email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          defaultValue={email}
          error={form.errors.email}
        />
        <PasswordField
          ref={passwordField}
          label="Password"
          name="password"
          autoComplete="current-password"
          error={form.errors.password}
          labelAside={
            <Link
              href="/forgot-password"
              onClick={forgotPassword}
              className="wa-quiet rounded-sm text-[13px]"
            >
              Forgot password?
            </Link>
          }
        />
        <div className="pt-1">
          <SubmitButton busy={form.busy} busyLabel="Signing in…">
            Sign in
          </SubmitButton>
        </div>
      </form>
      <AuthDivider />
      <div className="flex flex-col gap-[22px]">
        <SsoButton ref={ssoButton} onClick={openSso} />
        <PasskeySignIn next={next} onError={form.setFormError} />
      </div>
      <p className="mt-[22px] text-[var(--wa-muted)] text-sm">
        No account yet?{' '}
        <Link href="/sign-up" className={AUTH_LINK}>
          Create an organisation
        </Link>
      </p>
    </AuthStep>
  );
}
