'use client';

// "Continue with SSO" on the sign-in page (FR-12, auth#5, D-158, D-AUTH): a step in the form panel,
// as in the website sign-in, that asks for the work email; the server finds the organisation by
// its verified domain and redirects to the identity provider. Providers are never listed; SSO
// sign-in skips the code screen (D-37).

import { SSO_COPY, ssoStartSchema } from '@weir/schemas';
import { Button } from '@weir/ui';
import { Loader2 } from 'lucide-react';
import { type FormEvent, type Ref, useState } from 'react';
import { startSsoAction } from '../../../actions/sso';
import { BuildingIcon } from '../_components/auth-icons';
import {
  AUTH_BUTTON,
  AUTH_BUTTON_OUTLINE,
  AUTH_QUIET_LINK,
  AuthHeading,
  AuthStep,
  Field,
  FormError,
  isNextRedirect,
} from '../_components/fields';

export function SsoButton({ onClick, ref }: { onClick: () => void; ref?: Ref<HTMLButtonElement> }) {
  return (
    <Button
      ref={ref}
      type="button"
      variant="outline"
      size="lg"
      className={AUTH_BUTTON_OUTLINE}
      onClick={onClick}
    >
      <BuildingIcon />
      Continue with SSO
    </Button>
  );
}

export function SsoStep({
  next,
  defaultEmail,
  onBack,
}: {
  next?: string | undefined;
  /** The email typed in the password form, to save typing it twice. */
  defaultEmail: string;
  /** "Use a different method": back to the password form. */
  onBack: (email: string) => void;
}) {
  const [email, setEmail] = useState(defaultEmail);
  const [busy, setBusy] = useState(false);
  const [fieldError, setFieldError] = useState<string>();
  const [formError, setFormError] = useState<string>();

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(undefined);
    const parsed = ssoStartSchema.safeParse({ email });
    if (!parsed.success) {
      setFieldError(parsed.error.issues[0]?.message);
      return;
    }
    setFieldError(undefined);
    setBusy(true);
    try {
      // Redirects to the identity provider on success.
      const result = await startSsoAction(parsed.data, next);
      if (result) {
        setFieldError(result.fieldError);
        setFormError(result.formError);
      }
    } catch (error) {
      if (isNextRedirect(error)) throw error;
      setFormError('Something went wrong. Try again in a moment.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthStep>
      <AuthHeading title={SSO_COPY.dialogTitle} subtitle={SSO_COPY.dialogDescription} />
      <FormError message={formError} />
      <form noValidate onSubmit={onSubmit}>
        <Field
          label="Work email"
          name="sso-email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          autoFocus
          value={email}
          onChange={(event) => {
            setEmail(event.currentTarget.value);
            setFieldError(undefined);
          }}
          error={fieldError}
        />
        <Button
          type="submit"
          size="lg"
          className={AUTH_BUTTON}
          disabled={busy}
          aria-busy={busy || undefined}
        >
          {busy ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
          {busy ? 'Redirecting…' : 'Continue to your provider'}
        </Button>
      </form>
      <p className="mt-[22px] text-[13px] text-[var(--wa-muted)] leading-normal">
        Works with Okta, Microsoft Entra ID and any SAML 2.0 provider. Ask your admin if you are not
        sure.
      </p>
      <button
        type="button"
        className={`${AUTH_QUIET_LINK} mt-[22px] cursor-pointer`}
        onClick={() => onBack(email)}
      >
        Use a different method
      </button>
    </AuthStep>
  );
}
