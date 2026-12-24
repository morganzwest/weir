'use client';

import { CircleCheck, CircleX, Info, LoaderCircle, TriangleAlert } from 'lucide-react';
import type * as React from 'react';
import {
  type ExternalToast,
  Toaster as Sonner,
  toast as sonnerToast,
  type ToasterProps,
} from 'sonner';

/** How long a toast stays: 4.2 s, or 7 s when it has an action to reach (prototype §3.9). */
const TOAST_MS = 4200;
export const TOAST_ACTION_MS = 7000;

/**
 * Toasts (prototype §3.9): bottom right, at most 4 visible, 4.2 s, 7 s with an action (set here,
 * so callers cannot forget). A ghost "Dismiss" button at the right end. Colours come from the theme
 * tokens, so toasts follow the `.dark` class on <html>. Kinds: success (circle-check), error
 * (circle-x), info (agent blue), warning (triangle-alert). Call `toast()` from `@weir/ui`.
 * The region is named "Messages" so it never shares a name with the topbar's Notifications bell.
 */
function Toaster(props: ToasterProps) {
  return (
    <Sonner
      className="toaster group"
      position="bottom-right"
      visibleToasts={4}
      duration={TOAST_MS}
      closeButton
      icons={{
        success: <CircleCheck className="size-4 text-success" />,
        error: <CircleX className="size-4 text-destructive" />,
        info: <Info className="size-4 text-agent" />,
        warning: <TriangleAlert className="size-4 text-warning" />,
        loading: <LoaderCircle className="size-4 animate-spin" />,
      }}
      style={
        {
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
          '--border-radius': 'var(--radius)',
          '--width': 'min(380px, calc(100vw - 32px))',
        } as React.CSSProperties
      }
      containerAriaLabel="Messages"
      toastOptions={{
        closeButtonAriaLabel: 'Dismiss',
        classNames: {
          description: 'text-muted-foreground!',
          actionButton: 'bg-primary! text-primary-foreground!',
          // The message takes the free width, so the action and Dismiss sit at the right end.
          content: 'min-w-0 flex-1',
          // Inside the toast at the right edge, a ghost icon button (Sonner floats a circle on
          // the top-left corner by default).
          closeButton:
            'static! order-last size-6! flex-none transform-none! rounded-md! border-0! bg-transparent! text-muted-foreground! hover:bg-accent! hover:text-foreground! focus-visible:ring-2! focus-visible:ring-ring!',
        },
      }}
      {...props}
    />
  );
}

/** An action toast stays 7 s unless the caller chose a duration. */
export function withActionDuration(data?: ExternalToast): ExternalToast | undefined {
  return data?.action && data.duration === undefined
    ? { ...data, duration: TOAST_ACTION_MS }
    : data;
}

type Show = (message: Parameters<typeof sonnerToast>[0], data?: ExternalToast) => string | number;
const wrap =
  (show: Show): Show =>
  (message, data) =>
    show(message, withActionDuration(data));

/** Sonner's `toast`, with the 7 s default for action toasts on every kind. */
const toast: typeof sonnerToast = Object.assign(wrap(sonnerToast), sonnerToast, {
  success: wrap(sonnerToast.success),
  error: wrap(sonnerToast.error),
  info: wrap(sonnerToast.info),
  warning: wrap(sonnerToast.warning),
  message: wrap(sonnerToast.message),
  loading: wrap(sonnerToast.loading),
});

export { Toaster, toast };
