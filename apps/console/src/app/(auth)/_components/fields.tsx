'use client';

// Form building blocks for the auth pages: labelled fields with inline errors wired through
// aria-invalid and aria-describedby, a password input with a show/hide toggle, and a hook that
// validates with the shared zod schema and focuses the first invalid field (auth.md §9). A field's
// error clears as soon as its value changes; a form-level error moves focus to the alert (or to
// the field the form names), so the keyboard path continues from the form.

import { Alert, AlertDescription, Button, cn, Input, Label } from '@weir/ui';
import { CircleAlert, CircleCheck, Eye, EyeOff, Info, Loader2 } from 'lucide-react';
import {
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useId,
  useRef,
  useState,
} from 'react';
import type { ZodType } from 'zod';

export type Errors = Record<string, string | undefined>;

export function useAuthForm<T>(
  schema: ZodType<T>,
  options: {
    /** Where focus goes after a form-level error with no field errors; the alert by default. */
    focusOnFormError?: () => void;
  } = {},
) {
  const formRef = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [formError, setFormError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const focusOnFormError = useRef(options.focusOnFormError);
  focusOnFormError.current = options.focusOnFormError;

  const focusFirstInvalid = useCallback(() => {
    // After React commits the aria-invalid attributes.
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
    });
  }, []);

  /** Returns parsed data, or null after showing the errors. */
  const validate = useCallback(
    (values: unknown): T | null => {
      const parsed = schema.safeParse(values);
      if (parsed.success) {
        setErrors({});
        return parsed.data;
      }
      const next: Errors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path.join('.');
        if (key && !next[key]) next[key] = issue.message;
      }
      setErrors(next);
      focusFirstInvalid();
      return null;
    },
    [schema, focusFirstInvalid],
  );

  const showServerErrors = useCallback(
    (result: { fieldErrors?: Errors | undefined; formError?: string | undefined }) => {
      setErrors(result.fieldErrors ?? {});
      setFormError(result.formError);
      if (result.fieldErrors && Object.keys(result.fieldErrors).length > 0) {
        focusFirstInvalid();
      } else if (result.formError) {
        // The submit button was disabled while busy and dropped focus: put it somewhere useful.
        requestAnimationFrame(() => {
          if (focusOnFormError.current) focusOnFormError.current();
          else errorRef.current?.focus();
        });
      }
    },
    [focusFirstInvalid],
  );

  /** The form's onChange: a field's inline error clears as soon as its value changes. */
  const clearFieldError = useCallback((event: FormEvent<HTMLFormElement>) => {
    const name = (event.target as { name?: unknown }).name;
    if (typeof name !== 'string' || !name) return;
    setErrors((current) => (current[name] ? { ...current, [name]: undefined } : current));
  }, []);

  return {
    formRef,
    errorRef,
    clearFieldError,
    errors,
    setErrors,
    formError,
    setFormError,
    busy,
    setBusy,
    validate,
    showServerErrors,
  };
}

export function AuthHeading({
  title,
  subtitle,
}: {
  title: string;
  subtitle?: ReactNode;
  /** Kept for callers; every heading is left-aligned in the Weir sign-in design (D-AUTH). */
  align?: 'center' | 'left';
}) {
  return (
    <div className="mb-[22px] flex flex-col gap-2.5">
      <h1 className="m-0 text-[var(--wa-ink)]">{title}</h1>
      {subtitle ? (
        <p className="m-0 text-[16px] text-[var(--wa-muted)] leading-[1.55]">{subtitle}</p>
      ) : null}
    </div>
  );
}

/** The 52 px tile above a heading: Carbon (Lime on dark) for a step, a Lime round for success. */
export function AuthIcon({
  children,
  tone = 'step',
}: {
  children: ReactNode;
  tone?: 'step' | 'success';
}) {
  return (
    <span
      className={cn(
        'mb-[22px] flex size-[52px] items-center justify-center [&_svg]:size-[26px]',
        tone === 'success'
          ? 'rounded-full bg-[#C6F432] text-[#16181D]'
          : 'rounded-[14px] bg-[var(--wa-icon-bg)] text-[var(--wa-icon-fg)]',
      )}
    >
      {children}
    </span>
  );
}

/** A step of an auth page: fades up on arrival (none under prefers-reduced-motion). */
export function AuthStep({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('wa-step w-full', className)}>{children}</div>;
}

/** "or" between the main form and the other ways in. */
export function AuthDivider({ label = 'or' }: { label?: string }) {
  return (
    <div className="my-[22px] flex items-center gap-3 text-[13px] text-[var(--wa-muted)]">
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--wa-line)]" />
      {label}
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--wa-line)]" />
    </div>
  );
}

/** Classes for the full-width pill buttons of the auth pages. */
export const AUTH_BUTTON = 'wa-btn wa-btn-primary w-full';
export const AUTH_BUTTON_OUTLINE = 'wa-btn wa-btn-outline w-full';
/** Quiet text actions such as "Use a different method" and "Back to sign in". */
export const AUTH_QUIET_LINK = 'wa-quiet rounded-sm text-sm';
/** Inline links in a sentence, such as "Join the waitlist". */
export const AUTH_LINK = 'wa-link rounded-sm';

/** A form-level error: danger alert with an icon, focusable so focus can move to it. */
export function FormError({
  message,
  ref,
}: {
  message?: string | undefined;
  ref?: Ref<HTMLDivElement> | undefined;
}) {
  if (!message) return null;
  return (
    <Alert
      ref={ref}
      variant="danger"
      role="alert"
      tabIndex={-1}
      className="mb-[22px] rounded-xl outline-none"
    >
      <CircleAlert aria-hidden="true" />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

/** A success or info notice on arrival, such as "Your email is verified." */
export function FormNotice({
  tone,
  message,
}: {
  tone: 'success' | 'info';
  message?: string | undefined;
}) {
  if (!message) return null;
  return (
    <Alert variant={tone} role="status" className="mb-[22px] rounded-xl">
      {tone === 'success' ? <CircleCheck aria-hidden="true" /> : <Info aria-hidden="true" />}
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

type FieldProps = Omit<ComponentProps<'input'>, 'id'> & {
  label: string;
  error?: string | undefined;
  /** Rendered at the right of the label row, such as "Forgot password?". */
  labelAside?: ReactNode;
  hint?: ReactNode;
  name: string;
};

export function Field({ label, error, labelAside, hint, name, className, ...props }: FieldProps) {
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  // The error replaces the hint, so only one line shows under the field.
  const showHint = Boolean(hint) && !error;
  const describedBy = [error ? errorId : null, showHint ? hintId : null].filter(Boolean).join(' ');
  return (
    <div className={cn('mb-[18px] flex flex-col gap-2', className)}>
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id} className="font-semibold text-sm">
          {label}
        </Label>
        {labelAside}
      </div>
      <Input
        id={id}
        name={name}
        className="wa-input"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        {...props}
      />
      {showHint ? (
        <p id={hintId} className="text-[13px] text-[var(--wa-muted)]">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="text-[13px] text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function PasswordField(props: Omit<FieldProps, 'type'>) {
  const [visible, setVisible] = useState(false);
  const id = useId();
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const { label, error, labelAside, hint, name, className, ...rest } = props;
  // The error replaces the hint, so only one line shows under the field.
  const showHint = Boolean(hint) && !error;
  const describedBy = [error ? errorId : null, showHint ? hintId : null].filter(Boolean).join(' ');
  return (
    <div className={cn('mb-[18px] flex flex-col gap-2', className)}>
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id} className="font-semibold text-sm">
          {label}
        </Label>
        {labelAside}
      </div>
      <div className="relative">
        <Input
          id={id}
          name={name}
          type={visible ? 'text' : 'password'}
          className="wa-input pr-12"
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy || undefined}
          {...rest}
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-full"
          aria-label={visible ? 'Hide password' : 'Show password'}
          aria-pressed={visible}
          onClick={() => setVisible((v) => !v)}
        >
          {visible ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
        </Button>
      </div>
      {showHint ? (
        <p id={hintId} className="text-[13px] text-[var(--wa-muted)]">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errorId} className="text-[13px] text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function SubmitButton({
  busy,
  busyLabel,
  children,
}: {
  busy: boolean;
  busyLabel: string;
  children: ReactNode;
}) {
  return (
    <Button
      type="submit"
      size="lg"
      className={AUTH_BUTTON}
      disabled={busy}
      aria-busy={busy || undefined}
    >
      {busy ? (
        <>
          <Loader2 className="animate-spin" aria-hidden="true" />
          {busyLabel}
        </>
      ) : (
        children
      )}
    </Button>
  );
}

/** Reads a form's text fields into a plain object. */
export function formValues(form: HTMLFormElement): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [key, value] of new FormData(form)) {
    if (typeof value === 'string') values[key] = value;
  }
  return values;
}

/** Next.js signals a server-action redirect by throwing; callers must let it through. */
export function isNextRedirect(error: unknown): boolean {
  const digest = (error as { digest?: unknown } | null)?.digest;
  return typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT');
}
