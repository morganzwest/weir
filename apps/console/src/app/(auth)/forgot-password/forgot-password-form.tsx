'use client';

import { AUTH_COPY, forgotPasswordSchema } from '@weir/schemas';
import { Button } from '@weir/ui';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { forgotPasswordAction } from '../../../actions/auth';
import { EnvelopeIcon } from '../_components/auth-icons';
import {
  AUTH_BUTTON_OUTLINE,
  AUTH_QUIET_LINK,
  AuthHeading,
  AuthIcon,
  AuthStep,
  Field,
  FormError,
  formValues,
  SubmitButton,
  useAuthForm,
} from '../_components/fields';

export function ForgotPasswordForm({ defaultEmail = '' }: { defaultEmail?: string }) {
  const form = useAuthForm(forgotPasswordSchema);
  const [sentTo, setSentTo] = useState<string>();

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = form.validate(formValues(event.currentTarget));
    if (!data) return;
    form.setFormError(undefined);
    form.setBusy(true);
    try {
      const result = await forgotPasswordAction(data);
      if (result.ok) setSentTo(result.email);
      else form.showServerErrors(result);
    } catch {
      form.setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      form.setBusy(false);
    }
  }

  if (sentTo) {
    return (
      <AuthStep>
        <AuthIcon>
          <EnvelopeIcon />
        </AuthIcon>
        <AuthHeading
          title="Check your email"
          subtitle={`If an account exists for ${sentTo}, a reset link is on its way. It expires in 30 minutes.`}
        />
        <Button asChild variant="outline" size="lg" className={AUTH_BUTTON_OUTLINE}>
          <Link href="/sign-in">Back to sign in</Link>
        </Button>
      </AuthStep>
    );
  }

  return (
    <AuthStep>
      <AuthHeading
        title="Reset your password"
        subtitle="We will email you a link to set a new password."
      />
      <FormError ref={form.errorRef} message={form.formError} />
      <form ref={form.formRef} noValidate onChange={form.clearFieldError} onSubmit={onSubmit}>
        <Field
          label="Work email"
          name="email"
          type="email"
          autoComplete="email"
          defaultValue={defaultEmail}
          placeholder="you@company.com"
          autoFocus
          error={form.errors.email}
        />
        <SubmitButton busy={form.busy} busyLabel="Sending…">
          Send reset link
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
