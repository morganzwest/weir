'use client';

// The record name in the topbar breadcrumbs on detail pages (prototype shell §2.3): `{ws} / Flows
// / {flow name}`. A detail page renders <BreadcrumbLabel label={name} /> and the shell's
// Breadcrumbs read it. The label is kept with the path it was set on, so a name never shows on
// another page while the next one loads; until then the crumb falls back to "Flow", "Agent", …

import { usePathname } from 'next/navigation';
import {
  createContext,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';

interface Label {
  path: string;
  label: string;
}

const LabelContext = createContext<Label | null>(null);
const SetLabelContext = createContext<Dispatch<SetStateAction<Label | null>> | null>(null);

export function BreadcrumbLabelProvider({ children }: { children: ReactNode }) {
  const [label, setLabel] = useState<Label | null>(null);
  return (
    <SetLabelContext.Provider value={setLabel}>
      <LabelContext.Provider value={label}>{children}</LabelContext.Provider>
    </SetLabelContext.Provider>
  );
}

/** Names the current detail page in the breadcrumbs; renders nothing. */
export function BreadcrumbLabel({ label }: { label: string }) {
  const setLabel = useContext(SetLabelContext);
  const path = usePathname();
  useEffect(() => {
    if (!setLabel) return;
    const own: Label = { path, label };
    setLabel(own);
    // Clear only our own label: the next page may already have set its own.
    return () => setLabel((current) => (current === own ? null : current));
  }, [setLabel, path, label]);
  return null;
}

/** The detail label for `pathname`, or undefined while it is unknown. */
export function useBreadcrumbLabel(pathname: string): string | undefined {
  const label = useContext(LabelContext);
  return useMemo(
    () => (label && label.path === pathname && label.label.trim() !== '' ? label.label : undefined),
    [label, pathname],
  );
}
