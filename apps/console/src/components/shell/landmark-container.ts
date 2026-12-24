'use client';

// Where a shell menu is portalled: the landmark its trigger sits in (the topbar header, the sidebar
// aside, or the drawer dialog). Menus are not modal (so the shell is never aria-hidden with
// focusable content, axe aria-hidden-focus); portalled to <body> they would sit outside every
// landmark (axe region). Radix positions the menu with `position: fixed`, so the container's
// overflow does not clip it.

import { useCallback, useState } from 'react';

const LANDMARKS = 'header, aside, nav, main, [role="dialog"]';

export function useLandmarkContainer() {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const ref = useCallback((trigger: HTMLElement | null) => {
    setContainer(trigger?.closest<HTMLElement>(LANDMARKS) ?? null);
  }, []);
  return { ref, container };
}
