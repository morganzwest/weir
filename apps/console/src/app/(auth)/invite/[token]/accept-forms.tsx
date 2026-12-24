'use client';

// The two ways to accept an invitation (D-163): create an account (full name and password, D-04
// rules) or, signed in with the invited address, join with one click.

import { AUTH_COPY, acceptInvitationNewSchema } from '@weir/schemas';
import { Button, Input, Label } from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { acceptInvitationAction, acceptInvitationNewAction } from '../../../../actions/invitations';
import {
  AUTH_BUTTON,
  Field,
  FormError,
  formValues,
  isNextRedirect,
  PasswordField,
  SubmitButton,
  useAuthForm,
} from '../../_components/fields';

export function AcceptNewForm({ token, email }: { token: string; email: string }) {
  const form = useAuthForm(acceptInvitationNewSchema);
  const emailId = useId();

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = form.validate({ ...formValues(event.currentTarget), token });
    if (!data) return;
    form.setFormError(undefined);
    form.setBusy(true);
    try {
      const result = await acceptInvitationNewAction(data);
      if (!result.ok) form.showServerErrors(result);
    } catch (error) {
      if (isNextRedirect(error)) throw error;
      form.setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      form.setBusy(false);
    }
  }

  return (
    <>
      <FormError ref={form.errorRef} message={form.formError} />
      <form ref={form.formRef} noValidate onChange={form.clearFieldError} onSubmit={onSubmit}>
        <div className="mb-[18px] flex flex-col gap-2">
          <Label htmlFor={emailId} className="font-semibold text-sm">
            Work email
          </Label>
          {/* Fixed by the invitation: shown as static, not as an editable field. */}
          <Input
            id={emailId}
            value={email}
            readOnly
            autoComplete="email"
            className="wa-input cursor-default bg-muted text-muted-foreground"
          />
        </div>
        <Field
          label="Full name"
          name="name"
          autoComplete="name"
          autoFocus
          error={form.errors.name}
        />
        <PasswordField
          label="Password"
          name="password"
          autoComplete="new-password"
          hint="At least 12 characters. A short phrase is easy to remember."
          error={form.errors.password}
        />
        <SubmitButton busy={form.busy} busyLabel="Joining…">
          Create account and join
        </SubmitButton>
      </form>
    </>
  );
}

export function AcceptExistingForm({
  token,
  organisationName,
}: {
  token: string;
  organisationName: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function join() {
    setBusy(true);
    setError(undefined);
    try {
      const result = await acceptInvitationAction(token);
      if (!result.ok) setError(result.formError ?? AUTH_COPY.somethingWentWrong);
    } catch (caught) {
      if (isNextRedirect(caught)) throw caught;
      setError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <FormError message={error} />
      <Button size="lg" className={AUTH_BUTTON} disabled={busy} onClick={() => void join()}>
        {busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
        Join {organisationName}
      </Button>
    </>
  );
}
