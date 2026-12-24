'use client';

// Six single-digit boxes for an authenticator code (prototype auth.md §4): digits only, typing
// advances, Backspace on an empty box goes back, a pasted code fills from the first box, and the
// sixth digit calls onComplete. The value is the six boxes joined. Changing `focusKey` puts focus
// back in the first box once the boxes are enabled again (after a wrong code).

import { cn } from '@weir/ui';
import { type ClipboardEvent, type KeyboardEvent, useEffect, useRef } from 'react';

const LENGTH = 6;

export function OtpInput({
  value,
  onChange,
  onComplete,
  invalid,
  describedBy,
  autoFocus,
  disabled,
  focusKey,
}: {
  value: string;
  onChange: (value: string) => void;
  onComplete?: ((value: string) => void) | undefined;
  invalid?: boolean | undefined;
  describedBy?: string | undefined;
  autoFocus?: boolean | undefined;
  disabled?: boolean | undefined;
  focusKey?: number | undefined;
}) {
  const boxes = useRef<(HTMLInputElement | null)[]>([]);
  const digits = Array.from({ length: LENGTH }, (_, i) => value[i] ?? '');

  useEffect(() => {
    if (autoFocus) boxes.current[0]?.focus();
  }, [autoFocus]);

  useEffect(() => {
    if (focusKey && !disabled) boxes.current[0]?.focus();
  }, [focusKey, disabled]);

  function update(next: string[], focusIndex: number) {
    const joined = next.join('').slice(0, LENGTH);
    onChange(joined);
    boxes.current[Math.min(focusIndex, LENGTH - 1)]?.focus();
    if (joined.length === LENGTH && /^\d{6}$/.test(joined)) onComplete?.(joined);
  }

  function onType(index: number, raw: string) {
    const typed = raw.replace(/\D/g, '');
    // Autofill (autocomplete="one-time-code") puts the whole code in one box: spread it.
    if (typed.length >= LENGTH) {
      update(typed.slice(0, LENGTH).split(''), LENGTH);
      return;
    }
    const digit = typed.slice(-1);
    const next = [...digits];
    next[index] = digit;
    // Keep the boxes contiguous: a digit typed past an empty box lands in the first empty one.
    const compact = next.join('').split('');
    update(compact, digit ? Math.min(compact.length, LENGTH - 1) : index);
  }

  function onKeyDown(index: number, event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Backspace' && !digits[index] && index > 0) {
      event.preventDefault();
      const next = [...digits];
      next[index - 1] = '';
      update(next.join('').split(''), index - 1);
    } else if (event.key === 'ArrowLeft' && index > 0) {
      event.preventDefault();
      boxes.current[index - 1]?.focus();
    } else if (event.key === 'ArrowRight' && index < LENGTH - 1) {
      event.preventDefault();
      boxes.current[index + 1]?.focus();
    }
  }

  function onPaste(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, LENGTH);
    if (!pasted) return;
    event.preventDefault();
    update(pasted.split(''), pasted.length);
  }

  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset would add a legend the design does not have; the group is named by aria-label (prototype auth.md §4).
    <div
      role="group"
      aria-label="6-digit code"
      aria-describedby={describedBy}
      className="grid grid-cols-6 gap-2"
    >
      {digits.map((digit, index) => (
        <input
          // biome-ignore lint/suspicious/noArrayIndexKey: the six boxes are fixed positions.
          key={index}
          ref={(element) => {
            boxes.current[index] = element;
          }}
          aria-label={`Digit ${index + 1}`}
          aria-invalid={invalid ? true : undefined}
          inputMode="numeric"
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          pattern="[0-9]*"
          maxLength={LENGTH}
          disabled={disabled}
          value={digit}
          data-filled={digit ? 'true' : undefined}
          onChange={(event) => onType(index, event.target.value)}
          onKeyDown={(event) => onKeyDown(index, event)}
          onPaste={onPaste}
          onFocus={(event) => event.currentTarget.select()}
          className={cn(
            'wa-otp wa-input min-w-0 border border-input px-0 text-center outline-none transition-[color,box-shadow,border-color]',
            'aria-invalid:border-danger disabled:opacity-50',
          )}
        />
      ))}
    </div>
  );
}
