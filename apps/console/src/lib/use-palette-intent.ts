'use client';

// Acts once on a command palette URL intent (T6.5, D-147): when `?{name}=...` is in the URL,
// calls `onIntent` with its value and removes it with replaceState, so reload and back do not run
// it again. Works whether the page was just opened or was already showing.

import { useSearchParams } from 'next/navigation';
import { useEffect, useRef } from 'react';

export function usePaletteIntent(name: string, onIntent: (value: string) => void) {
  const searchParams = useSearchParams();
  const value = searchParams.get(name);
  const handler = useRef(onIntent);
  handler.current = onIntent;

  useEffect(() => {
    if (value === null) return;
    const url = new URL(window.location.href);
    url.searchParams.delete(name);
    window.history.replaceState(window.history.state, '', url);
    handler.current(value);
  }, [name, value]);
}
