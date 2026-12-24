'use client';

import { AUTH_COPY, resendVerificationSchema } from '@weir/schemas';
import { type FormEvent, useState } from 'react';
import { resendVerificationAction } from '../../../actions/auth';
import { Field, FormError, formValues, SubmitButton, useAuthForm } from '../_components/fields';

export function ResendForm() {
  const form = useAuthForm(resendVerificationSchema);
  const [sent, setSent] = useState<string>();

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = form.validate(formValues(event.currentTarget));
    if (!data) return;
    form.setFormError(undefined);
    form.setBusy(true);
    try {
      const result = await resendVerificationAction(data);
      if (result.ok) setSent(data.email);
      else form.showServerErrors(result);
    } catch {
      form.setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      form.setBusy(false);
    }
  }

  if (sent) {
    return (
      <p role="status" className="text-[15px] text-[var(--wa-muted)]">
        If {sent} needs verifying, a new link is on its way.
      </p>
    );
  }
  return (
    <form ref={form.formRef} noValidate onChange={form.clearFieldError} onSubmit={onSubmit}>
      <FormError ref={form.errorRef} message={form.formError} />
      <Field
        label="Work email"
        name="email"
        type="email"
        autoComplete="email"
        placeholder="you@company.com"
        error={form.errors.email}
      />
      <SubmitButton busy={form.busy} busyLabel="Sending…">
        Send a new link
      </SubmitButton>
    </form>
  );
}
