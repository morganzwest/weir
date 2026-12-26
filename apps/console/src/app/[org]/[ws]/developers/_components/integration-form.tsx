'use client';

// Form pieces shared by the HubSpot and Microsoft Teams cards of Settings > Integrations
// (D-218, D-219): a labelled text field with its hint and error, a labelled switch with its hint,
// and the form's alert. Errors are announced with an icon and a word, never colour alone.

import { Alert, AlertDescription, Input, Label, Switch } from '@weir/ui';
import { CircleX } from 'lucide-react';

export type FieldErrors = Record<string, string>;

export function FieldError({ id, message }: { id: string; message: string | undefined }) {
  if (!message) return null;
  return (
    <p id={id} className="flex items-start gap-1.5 text-[13px] text-danger">
      <CircleX aria-hidden="true" className="mt-0.5 size-3.5 flex-none" />
      <span>{message}</span>
    </p>
  );
}

/** Frames to wait for the errors to render: React may commit them after the next frame. */
const FOCUS_FRAMES = 30;

/** Moves focus to the first invalid field of a form after its errors render. */
export function focusFirstInvalid(formId: string) {
  let left = FOCUS_FRAMES;
  const attempt = () => {
    const field = document
      .getElementById(formId)
      ?.querySelector<HTMLElement>('[aria-invalid="true"]:not(:disabled)');
    if (field) field.focus();
    else if (left-- > 0) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}

/** `errors` without `name`, or the same object when it had none (for clearing on edit). */
export function withoutError(errors: FieldErrors, name: string): FieldErrors {
  if (!errors[name]) return errors;
  const { [name]: _cleared, ...rest } = errors;
  return rest;
}

export function TextField({
  formId,
  name,
  label,
  value,
  onChange,
  error,
  type = 'text',
  placeholder,
  hint,
  mono = false,
  autoFocus = false,
}: {
  formId: string;
  name: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  error: string | undefined;
  type?: 'text' | 'password' | 'url';
  placeholder?: string;
  hint?: string;
  mono?: boolean;
  autoFocus?: boolean;
}) {
  const inputId = `${formId}-${name}`;
  const errorId = `${inputId}-error`;
  const hintId = `${inputId}-hint`;
  const described = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ');
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={inputId}>{label}</Label>
      <Input
        id={inputId}
        name={name}
        type={type}
        value={value}
        autoComplete="off"
        spellCheck={false}
        autoFocus={autoFocus}
        placeholder={placeholder}
        className={mono ? 'font-mono' : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={described || undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {hint ? (
        <p id={hintId} className="text-[12.5px] text-muted-foreground">
          {hint}
        </p>
      ) : null}
      <FieldError id={errorId} message={error} />
    </div>
  );
}

export function SwitchField({
  id,
  label,
  hint,
  checked,
  disabled = false,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-start gap-3">
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        onCheckedChange={onChange}
        className="mt-0.5"
      />
      <div className="grid gap-0.5">
        <Label htmlFor={id}>{label}</Label>
        <p id={`${id}-hint`} className="text-[12.5px] text-muted-foreground">
          {hint}
        </p>
      </div>
    </div>
  );
}

export function FormAlert({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <Alert variant="danger">
      <CircleX aria-hidden="true" />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}
