'use client';

// Radix dialogs return focus only to their Trigger. Dialogs opened from state (a button that sets
// `open`, a toast action, a URL parameter) have none, so focus would fall to <body> on close.
// This remembers what had focus when the dialog opened and puts it back (WCAG 2.4.3).

import { useCallback, useLayoutEffect, useRef } from 'react';

export function useReturnFocus(open: boolean): (event: Event) => void {
  const previous = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open && document.activeElement instanceof HTMLElement) {
      previous.current = document.activeElement;
    }
  }, [open]);
  return useCallback((event: Event) => {
    const target = previous.current;
    previous.current = null;
    if (target?.isConnected) {
      event.preventDefault();
      target.focus();
    }
  }, []);
}
