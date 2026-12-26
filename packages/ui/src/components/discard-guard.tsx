'use client';

import { Dialog as DialogPrimitive } from 'radix-ui';
import * as React from 'react';
import { Button } from './button';

/**
 * Discard guard for dialogs and sheets (D-310). Once someone types in a text box inside, a click
 * outside or Escape asks "Discard what you typed?" instead of closing. Cancel, the close button
 * and a close after saving are deliberate, so they close at once, as before.
 */

/** Inputs whose values are text a person typed; search boxes and comboboxes only filter. */
const TEXT_INPUT_TYPES = new Set(['', 'text', 'email', 'password', 'number', 'tel', 'url']);

interface TargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  readOnly?: boolean;
  getAttribute?: (name: string) => string | null;
}

/** Whether an input event came from typing into a text field (not a filter or a picker). */
export function isTypingTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as TargetLike;
  if (element.readOnly) return false;
  if (element.getAttribute?.('role') === 'combobox') return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName?.toLowerCase();
  if (tag === 'textarea') return true;
  if (tag === 'input') return TEXT_INPUT_TYPES.has((element.type ?? '').toLowerCase());
  return false;
}

/** Tells the guard when the dialog's content has gone, however it was closed. */
function OnUnmount({ run }: { run: () => void }) {
  const latest = React.useRef(run);
  latest.current = run;
  React.useEffect(() => () => latest.current(), []);
  return null;
}

type Dismiss = { preventDefault: () => void; defaultPrevented: boolean };

export function useDiscardGuard(enabled: boolean) {
  const [dirty, setDirty] = React.useState(false);
  const [asking, setAsking] = React.useState(false);
  const closeRef = React.useRef<HTMLButtonElement>(null);

  const onInputCapture = (event: React.SyntheticEvent) => {
    if (enabled && !dirty && isTypingTarget(event.target)) setDirty(true);
  };

  /** Wraps a dismiss handler: the caller's first, then the guard if nothing prevented it. */
  const guard =
    <E extends Dismiss>(handler?: (event: E) => void) =>
    (event: E) => {
      handler?.(event);
      if (!enabled || !dirty || event.defaultPrevented) return;
      event.preventDefault();
      setAsking(true);
    };

  const element = enabled ? (
    <>
      {/* The guard outlives the content: text saved or cancelled must not count next time. */}
      <OnUnmount run={() => setDirty(false)} />
      {/* Closes the dialog this guard belongs to once "Discard" is chosen. */}
      <DialogPrimitive.Close ref={closeRef} hidden tabIndex={-1} aria-hidden="true" />
      <DialogPrimitive.Root open={asking} onOpenChange={setAsking}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Overlay className="data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/40 data-[state=closed]:animate-out data-[state=open]:animate-in" />
          <DialogPrimitive.Content
            role="alertdialog"
            data-slot="discard-confirm"
            className="data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-xl border bg-background p-6 shadow-[0_10px_30px_-10px_rgba(0,0,0,0.25)] duration-200 data-[state=closed]:animate-out data-[state=open]:animate-in sm:max-w-[420px] dark:shadow-[0_10px_30px_-10px_rgba(0,0,0,0.7)]"
          >
            <div className="flex flex-col gap-1.5">
              <DialogPrimitive.Title className="font-semibold text-lg leading-tight tracking-[-0.02em]">
                Discard what you typed?
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="text-[13.5px] text-muted-foreground">
                Closing this window loses what you typed in it.
              </DialogPrimitive.Description>
            </div>
            {/* Keep editing comes first, so the dialog focuses the safe choice. */}
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
              <Button type="button" variant="outline" onClick={() => setAsking(false)}>
                Keep editing
              </Button>
              <Button
                type="button"
                variant="destructive"
                onClick={() => {
                  setAsking(false);
                  setDirty(false);
                  closeRef.current?.click();
                }}
              >
                Discard
              </Button>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </>
  ) : null;

  return { onInputCapture, guard, element };
}
