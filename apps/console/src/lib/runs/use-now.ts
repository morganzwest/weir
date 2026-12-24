'use client';

// The console's clock for relative times and live durations (prototype: active runs tick every
// second). Safe to hydrate: while React hydrates server HTML, `useNow` returns the time the server
// rendered with (`ServerNow` in the root layout), so the server and the browser print the same
// "3 min ago"; right after, it switches to the browser's clock. Renders after hydration (client
// navigation, popovers) start from the browser's clock. Ticks only while `active`, so finished
// pages render once and stop (D-203).

import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';

const ServerNowContext = createContext<number | null>(null);

/** Root layout: the server's render time, which hydration reads instead of the browser's clock. */
export function ServerNow({ value, children }: { value: number; children: ReactNode }) {
  return createElement(ServerNowContext.Provider, { value }, children);
}

const subscribeNothing = () => () => {};

/** True while React hydrates server HTML (and on the server), false afterwards. */
function useHydrating(): boolean {
  return useSyncExternalStore(
    subscribeNothing,
    () => false,
    () => true,
  );
}

export function useNow(active: boolean, intervalMs = 1_000): number {
  const serverNow = useContext(ServerNowContext);
  const hydrating = useHydrating();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);
  if (hydrating && serverNow !== null) return serverNow;
  return now ?? Date.now();
}
