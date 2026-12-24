'use client';

import { AUTH_COPY, resetPasswordSchema } from '@weir/schemas';
import { Button } from '@weir/ui';
import Link from 'next/link';
import { type FormEvent, useEffect, useState } from 'react';
import { resetPasswordAction } from '../../../actions/auth';
import {
  AUTH_BUTTON,
  AUTH_QUIET_LINK,
  AuthHeading,
  AuthStep,
  FormError,
  formValues,
  isNextRedirect,
  PasswordField,
  SubmitButton,
  useAuthForm,
} from '../_components/fields';

function LinkInvalid() {
  return (
    <AuthStep>
      <AuthHeading title="Link not valid" subtitle={AUTH_COPY.resetLinkInvalid} />
      <Button asChild size="lg" className={AUTH_BUTTON}>
        <Link href="/forgot-password">Request a new link</Link>
      </Button>
      <p className="mt-[22px]">
        <Link href="/sign-in" className={AUTH_QUIET_LINK}>
          Back to sign in
        </Link>
      </p>
    </AuthStep>
  );
}

export function ResetPasswordForm({ token }: { token?: string | undefined }) {
  const form = useAuthForm(resetPasswordSchema);
  const [expired, setExpired] = useState(!token);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = form.validate({ ...formValues(event.currentTarget), token });
    if (!data) return;
    form.setFormError(undefined);
    form.setBusy(true);
    try {
      const result = await resetPasswordAction(data);
      if (result && !result.ok) {
        if (result.formError === AUTH_COPY.resetLinkInvalid) setExpired(true);
        else form.showServerErrors(result);
      }
    } catch (error) {
      if (isNextRedirect(error)) throw error;
      form.setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      form.setBusy(false);
    }
  }

  useEffect(() => {
    // The page's title follows the state when the link turns out to be dead on submit.
    if (expired) document.title = document.title.replace('Set a new password', 'Link not valid');
  }, [expired]);

  if (expired) return <LinkInvalid />;

  return (
    <AuthStep>
      <AuthHeading title="Set a new password" subtitle="You will be signed out everywhere else." />
      <FormError ref={form.errorRef} message={form.formError} />
      <form ref={form.formRef} noValidate onChange={form.clearFieldError} onSubmit={onSubmit}>
        <PasswordField
          label="New password"
          name="password"
          autoComplete="new-password"
          autoFocus
          hint="At least 12 characters. A short phrase is easy to remember."
          error={form.errors.password}
        />
        <SubmitButton busy={form.busy} busyLabel="Saving…">
          Set password
        </SubmitButton>
      </form>
      <p className="mt-[22px]">
        <Link href="/sign-in" className={AUTH_QUIET_LINK}>
          Back to sign in
        </Link>
      </p>
    </AuthStep>
  );
}
