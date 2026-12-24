'use client';

// The sign-up wizard (FR-01, auth.md §7, D-163): 1 account, 2 organisation (region fixed to the
// Ireland (EU) and shown read-only, D-01, D-337; the slug is derived, D-02), 3 model providers with optional keys,
// 4 teammates to invite as Builders (no sample organisation, D-35). Values persist between steps;
// "Back" clears errors; errors are inline and focus moves to the first invalid field. Nothing is
// created until "Create organisation"; a key the provider rejects brings the wizard back to step 3.

import {
  AUTH_COPY,
  invalidEmailsMessage,
  MAX_INVITES_PER_REQUEST,
  MEMBERS_COPY,
  PROVIDER_LABELS,
  parseEmailList,
  providerApiKeySchema,
  SIGN_UP_PROVIDERS,
  type SignUpProvider,
  signUpSchema,
} from '@weir/schemas';
import {
  Button,
  Checkbox,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
  Textarea,
} from '@weir/ui';
import Link from 'next/link';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { signUpWizardAction } from '../../../actions/sign-up';
import { EnvelopeIcon } from '../_components/auth-icons';
import {
  AUTH_BUTTON_OUTLINE,
  AUTH_LINK,
  AuthHeading,
  AuthIcon,
  type Errors,
  Field,
  FormError,
  PasswordField,
  SubmitButton,
} from '../_components/fields';
import { ResendVerification } from '../_components/resend-verification';

const STEPS = 4;

const KEY_PREFIX: Record<SignUpProvider, string> = {
  anthropic: 'sk-ant-… (optional, add later)',
  openai: 'sk-… (optional, add later)',
  google: 'AIza… (optional, add later)',
  mistral: 'Optional, add later',
};

const PROVIDER_NAME: Record<SignUpProvider, string> = {
  anthropic: PROVIDER_LABELS.anthropic,
  openai: PROVIDER_LABELS.openai,
  google: 'Google Gemini',
  mistral: PROVIDER_LABELS.mistral,
};

interface Values {
  name: string;
  email: string;
  password: string;
  terms: boolean;
  organisationName: string;
  providers: Record<SignUpProvider, { checked: boolean; apiKey: string }>;
  invites: string;
}

const INITIAL: Values = {
  name: '',
  email: '',
  password: '',
  terms: false,
  organisationName: '',
  providers: {
    anthropic: { checked: true, apiKey: '' },
    openai: { checked: false, apiKey: '' },
    google: { checked: false, apiKey: '' },
    mistral: { checked: false, apiKey: '' },
  },
  invites: '',
};

const STEP_FIELDS: Record<number, readonly string[]> = {
  1: ['name', 'email', 'password', 'terms'],
  2: ['organisationName'],
};

/** Errors for one step, computed with the same schemas the server uses. */
function validateStep(step: number, values: Values): Errors {
  const errors: Errors = {};
  if (step <= 2) {
    const parsed = signUpSchema.safeParse({
      name: values.name,
      email: values.email,
      password: values.password,
      terms: values.terms,
      organisationName: step === 1 ? 'Placeholder' : values.organisationName,
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const key = issue.path.join('.');
        if (STEP_FIELDS[step]?.includes(key) && !errors[key]) errors[key] = issue.message;
      }
    }
  } else if (step === 3) {
    for (const provider of SIGN_UP_PROVIDERS) {
      const { checked, apiKey } = values.providers[provider];
      if (!checked || apiKey.trim() === '') continue;
      const parsed = providerApiKeySchema.safeParse(apiKey);
      if (!parsed.success) errors[`key.${provider}`] = parsed.error.issues[0]?.message;
    }
  } else {
    const { emails, invalid } = parseEmailList(values.invites);
    if (invalid.length > 0) errors.invites = invalidEmailsMessage(invalid);
    else if (emails.length > MAX_INVITES_PER_REQUEST) errors.invites = MEMBERS_COPY.tooManyEmails;
  }
  return errors;
}

function TermsDialog() {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type="button" className="underline underline-offset-3">
          terms
        </button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Terms and data processing</DialogTitle>
          <DialogDescription>
            Your organisation’s data, prompts and ledger entries are processed and stored in
            Ireland, in the EU, encrypted at rest, and never used to train models. Model providers
            are your own sub-processors under your keys.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Close</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Progress({ step }: { step: number }) {
  return (
    <div className="mb-6">
      <div role="img" aria-label={`Step ${step} of ${STEPS}`} className="grid grid-cols-4 gap-1.5">
        {Array.from({ length: STEPS }, (_, i) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed four segments
            key={i}
            className={cn(
              'h-1 rounded-full',
              i < step ? 'bg-[var(--wa-accent)]' : 'bg-[var(--wa-line)]',
            )}
          />
        ))}
      </div>
      <p className="mt-2 font-semibold text-[13px] text-muted-foreground" aria-hidden="true">
        Step {step} of {STEPS}
      </p>
    </div>
  );
}

export function SignUpForm() {
  const [step, setStep] = useState(1);
  const [values, setValues] = useState<Values>(INITIAL);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<{ email: string }>();
  const formRef = useRef<HTMLFormElement>(null);
  const headingRef = useRef<HTMLDivElement>(null);
  const termsId = useId();
  const invitesId = useId();
  const shownStep = useRef(step);

  // Moving between steps puts focus at the new step's heading. On first load "Full name" has
  // focus (autoFocus); comparing steps keeps that true under Strict Mode's double effects.
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    const h1 = headingRef.current?.querySelector<HTMLElement>('h1');
    h1?.setAttribute('tabindex', '-1');
    h1?.focus();
  }, [step]);

  // A field's inline error clears as soon as its value changes; the form error stays until the
  // next submit.
  const clearError = (key: string) =>
    setErrors((current) => (current[key] ? { ...current, [key]: undefined } : current));
  const set = <K extends keyof Values>(key: K, value: Values[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    clearError(key);
  };
  const setProvider = (
    provider: SignUpProvider,
    patch: Partial<Values['providers'][SignUpProvider]>,
  ) => {
    setValues((current) => ({
      ...current,
      providers: { ...current.providers, [provider]: { ...current.providers[provider], ...patch } },
    }));
    clearError(`key.${provider}`);
  };

  function showErrors(next: Errors) {
    setErrors(next);
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const stepErrors = validateStep(step, values);
    if (Object.values(stepErrors).some(Boolean)) {
      showErrors(stepErrors);
      return;
    }
    setErrors({});
    if (step < STEPS) {
      setStep(step + 1);
      return;
    }
    setFormError(undefined);
    setBusy(true);
    try {
      const result = await signUpWizardAction({
        name: values.name,
        email: values.email,
        password: values.password,
        terms: values.terms,
        organisationName: values.organisationName,
        providers: SIGN_UP_PROVIDERS.filter((p) => values.providers[p].checked).map((p) => ({
          provider: p,
          apiKey: values.providers[p].apiKey,
        })),
        invites: values.invites,
      });
      if (result.ok) {
        setSent({ email: result.email });
        return;
      }
      setFormError(result.formError);
      if (result.fieldErrors) {
        const mapped: Errors = {};
        for (const [key, message] of Object.entries(result.fieldErrors)) {
          mapped[key.startsWith('invites') ? 'invites' : key] = message;
        }
        if (result.step && result.step !== step) setStep(result.step);
        showErrors(mapped);
      }
    } catch {
      setFormError(AUTH_COPY.somethingWentWrong);
    } finally {
      setBusy(false);
    }
  }

  function back() {
    setErrors({});
    setFormError(undefined);
    setStep((current) => Math.max(1, current - 1));
  }

  if (sent) {
    return (
      <div className="wa-step w-full">
        <AuthIcon>
          <EnvelopeIcon />
        </AuthIcon>
        <AuthHeading
          title="Check your email"
          subtitle={`We’ve sent a link to ${sent.email}. Open it within 24 hours to verify your email, then sign in.`}
        />
        <ResendVerification email={sent.email}>
          <Button asChild variant="outline" size="lg" className={AUTH_BUTTON_OUTLINE}>
            <Link href={`/sign-in?email=${encodeURIComponent(sent.email)}`}>Back to sign in</Link>
          </Button>
        </ResendVerification>
      </div>
    );
  }

  const orgLabel = values.organisationName.trim() || 'your organisation';
  const heading =
    step === 1
      ? {
          title: 'Create your account',
          subtitle: 'You’ll be the owner of a new organisation.',
        }
      : step === 2
        ? {
            title: 'Your organisation',
            subtitle:
              'Each organisation is an isolated tenant with its own data, keys and billing.',
          }
        : step === 3
          ? {
              title: 'Connect model providers',
              subtitle:
                'Bring your own keys. Agents can use any connected provider and you can switch per agent.',
            }
          : {
              title: 'Invite your team',
              subtitle: `They’ll get an email to join ${orgLabel}.`,
            };

  return (
    <div className="wa-step w-full">
      <Progress step={step} />
      <div ref={headingRef} className="[&_h1]:outline-none">
        <AuthHeading align="left" title={heading.title} subtitle={heading.subtitle} />
      </div>
      <FormError message={formError} />
      <form ref={formRef} noValidate onSubmit={onSubmit}>
        {step === 1 ? (
          <>
            <Field
              label="Full name"
              name="name"
              autoComplete="name"
              // Coming back to step 1 focuses the step heading instead (effect above).
              autoFocus
              value={values.name}
              onChange={(e) => set('name', e.target.value)}
              error={errors.name}
            />
            <Field
              label="Work email"
              name="email"
              type="email"
              autoComplete="email"
              value={values.email}
              onChange={(e) => set('email', e.target.value)}
              error={errors.email}
            />
            <PasswordField
              label="Password"
              name="password"
              autoComplete="new-password"
              hint="At least 12 characters. A short phrase is easy to remember."
              value={values.password}
              onChange={(e) => set('password', e.target.value)}
              error={errors.password}
            />
            <div className="mb-5 space-y-1.5">
              <div className="flex items-start gap-2">
                <Checkbox
                  id={termsId}
                  checked={values.terms}
                  onCheckedChange={(value) => set('terms', value === true)}
                  aria-invalid={errors.terms ? true : undefined}
                  aria-describedby={errors.terms ? `${termsId}-error` : undefined}
                  className="mt-0.5"
                />
                <div className="text-sm">
                  <Label htmlFor={termsId} className="inline font-normal">
                    I agree to the
                  </Label>{' '}
                  <TermsDialog /> and the data processing agreement
                </div>
              </div>
              {errors.terms ? (
                <p id={`${termsId}-error`} className="text-danger text-xs">
                  {errors.terms}
                </p>
              ) : null}
            </div>
          </>
        ) : step === 2 ? (
          <>
            <Field
              label="Organisation name"
              name="organisationName"
              autoComplete="organization"
              value={values.organisationName}
              onChange={(e) => set('organisationName', e.target.value)}
              error={errors.organisationName}
            />
            <dl className="mb-5 rounded-xl border px-3.5 py-2.5 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">Data region</dt>
                <dd>Ireland (EU)</dd>
              </div>
              <div className="mt-1 flex justify-between gap-3">
                <dt className="text-muted-foreground">First workspace</dt>
                <dd>Production</dd>
              </div>
            </dl>
            <p className="-mt-3 mb-5 text-muted-foreground text-xs">
              Weir stores your data in Ireland, in the EU. Model providers you connect may process
              prompts outside the EU.
            </p>
          </>
        ) : step === 3 ? (
          <fieldset className="mb-5">
            <legend className="sr-only">Model providers</legend>
            <ul className="grid gap-2">
              {SIGN_UP_PROVIDERS.map((provider) => (
                <ProviderCard
                  key={provider}
                  provider={provider}
                  checked={values.providers[provider].checked}
                  apiKey={values.providers[provider].apiKey}
                  error={errors[`key.${provider}`]}
                  onChecked={(checked) => setProvider(provider, { checked })}
                  onKey={(apiKey) => setProvider(provider, { apiKey })}
                />
              ))}
            </ul>
            <p className="mt-3 text-muted-foreground text-xs">
              Keys are encrypted with a per-tenant key and never shown again.
            </p>
          </fieldset>
        ) : (
          <div className="mb-5 flex flex-col gap-2">
            <Label htmlFor={invitesId} className="font-semibold text-sm">
              Email addresses
            </Label>
            <Textarea
              id={invitesId}
              className="rounded-xl text-base"
              rows={3}
              value={values.invites}
              onChange={(e) => set('invites', e.target.value)}
              placeholder="name@company.com, another@company.com"
              aria-invalid={errors.invites ? true : undefined}
              aria-describedby={`${invitesId}-hint${errors.invites ? ` ${invitesId}-error` : ''}`}
            />
            <p id={`${invitesId}-hint`} className="text-muted-foreground text-xs">
              Separate with commas or new lines. Everyone joins as Builder; change roles later.
            </p>
            {errors.invites ? (
              <p id={`${invitesId}-error`} className="text-danger text-xs">
                {errors.invites}
              </p>
            ) : null}
          </div>
        )}
        <div className="flex gap-2">
          {step === 1 ? (
            <Button asChild variant="ghost" size="lg" className="wa-btn font-semibold">
              <Link href="/sign-in">Cancel</Link>
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="lg"
              className="wa-btn wa-btn-outline"
              onClick={back}
              disabled={busy}
            >
              Back
            </Button>
          )}
          <div className="flex-1">
            <SubmitButton busy={busy} busyLabel="Creating organisation…">
              {step < STEPS ? 'Continue' : 'Create organisation'}
            </SubmitButton>
          </div>
        </div>
      </form>
      <p className="mt-[22px] text-muted-foreground text-sm">
        Already have an account?{' '}
        <Link href="/sign-in" className={AUTH_LINK}>
          Sign in
        </Link>
      </p>
    </div>
  );
}

function ProviderCard({
  provider,
  checked,
  apiKey,
  error,
  onChecked,
  onKey,
}: {
  provider: SignUpProvider;
  checked: boolean;
  apiKey: string;
  error: string | undefined;
  onChecked: (checked: boolean) => void;
  onKey: (apiKey: string) => void;
}) {
  const id = useId();
  const label = PROVIDER_NAME[provider];
  return (
    <li className="rounded-xl border p-3.5">
      <div className="flex items-center gap-2">
        <Checkbox
          id={id}
          checked={checked}
          onCheckedChange={(value) => onChecked(value === true)}
        />
        <Label htmlFor={id} className="font-medium">
          {label}
        </Label>
      </div>
      {checked ? (
        <div className="mt-2 space-y-1">
          <Input
            value={apiKey}
            onChange={(e) => onKey(e.target.value)}
            placeholder={KEY_PREFIX[provider]}
            aria-label={`${label} API key`}
            autoComplete="off"
            spellCheck={false}
            className="wa-mono h-10 rounded-[10px] text-xs"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
          />
          {error ? (
            <p id={`${id}-error`} className="text-danger text-xs">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
