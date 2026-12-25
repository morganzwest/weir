'use client';

// The first account and the organisation on one page (approved first-run mockup, FR-01). Model
// providers and invitations come next, in the set-up guide.

import { AUTH_COPY, orgSlugCandidates, signUpSchema } from '@weir/schemas';
import { type FormEvent, useState } from 'react';
import { setUpInstallAction } from '../../../actions/set-up';
import {
  AuthHeading,
  AuthStep,
  Field,
  FormError,
  formValues,
  isNextRedirect,
  PasswordField,
  SubmitButton,
  useAuthForm,
} from '../_components/fields';

/** The address the organisation will get: the first free slug, and on a new server all are free. */
function addressHint(host: string, organisationName: string): string {
  const [slug] = orgSlugCandidates(organisationName, 1);
  return organisationName.trim().length < 2 || !slug
    ? 'This becomes part of your address, which cannot be changed later.'
    : `Your address will be ${host}/${slug}. It cannot be changed later.`;
}

export function SetUpForm({ token, host }: { token: string; host: string }) {
  const form = useAuthForm(signUpSchema);
  const [organisationName, setOrganisationName] = useState('');

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = form.validate(formValues(event.currentTarget));
    if (!data) return;
    form.setFormError(undefined);
    form.setBusy(true);
    try {
      // Redirects on success.
      const result = await setUpInstallAction(token, data);
      if (result) form.showServerErrors(result);
    } catch (error) {
      if (isNextRedirect(error)) throw error;
      form.setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      form.setBusy(false);
    }
  }

  return (
    <AuthStep>
      <AuthHeading
        title="Set up Weir"
        subtitle="Create the first account on this server. You’ll be the owner."
      />
      <FormError ref={form.errorRef} message={form.formError} />
      <form ref={form.formRef} noValidate onChange={form.clearFieldError} onSubmit={onSubmit}>
        <Field
          label="Full name"
          name="name"
          autoComplete="name"
          autoFocus
          error={form.errors.name}
        />
        <Field
          label="Work email"
          name="email"
          type="email"
          autoComplete="email"
          error={form.errors.email}
        />
        <PasswordField
          label="Password"
          name="password"
          autoComplete="new-password"
          hint="At least 12 characters. A short phrase is easy to remember."
          error={form.errors.password}
        />
        <Field
          label="Organisation name"
          name="organisationName"
          autoComplete="organization"
          value={organisationName}
          onChange={(event) => setOrganisationName(event.target.value)}
          hint={
            <span className="[overflow-wrap:anywhere]">{addressHint(host, organisationName)}</span>
          }
          error={form.errors.organisationName}
        />
        <SubmitButton busy={form.busy} busyLabel="Creating organisation…">
          Create organisation
        </SubmitButton>
      </form>
      <p className="mt-[18px] text-[var(--wa-muted)] text-sm">
        This link works once. After this, people join by invitation.
      </p>
    </AuthStep>
  );
}
