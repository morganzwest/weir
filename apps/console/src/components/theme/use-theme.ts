'use client';

// The user's theme choice (FR-123: light, dark or system), kept per browser in localStorage as in
// the prototype. ThemeSync keeps the `dark` class on <html> in step with it, with the system
// setting and with other tabs; useThemePreference reads it and setThemePreference changes it.

import { useLayoutEffect, useSyncExternalStore } from 'react';
import {
  parseThemePreference,
  systemScheme,
  THEME_STORAGE_KEY,
  type ThemePreference,
  themeIsDark,
} from '../../lib/shell-prefs';

const CHANGE_EVENT = 'weir:theme';
const SYSTEM_LIGHT = '(prefers-color-scheme: light)';

function readPreference(): ThemePreference {
  try {
    return parseThemePreference(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    // Storage blocked (privacy mode): follow the system.
    return 'system';
  }
}

function applyTheme() {
  const dark = themeIsDark(
    readPreference(),
    systemScheme((query) => window.matchMedia(query)),
  );
  const root = document.documentElement;
  if (root.classList.contains('dark') !== dark) root.classList.toggle('dark', dark);
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === THEME_STORAGE_KEY) onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** Saves the choice for this browser and applies it at once. */
export function setThemePreference(preference: ThemePreference) {
  try {
    if (preference === 'system') window.localStorage.removeItem(THEME_STORAGE_KEY);
    else window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage blocked: the choice lasts until the page is reloaded.
  }
  applyTheme();
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** The saved choice; 'system' on the server and while nothing is saved. */
export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, readPreference, () => 'system');
}

/** Keeps the `dark` class right after React renders the document and when anything changes. */
export function ThemeSync() {
  useLayoutEffect(() => {
    applyTheme();
    // Browsers report light or dark; a switch between them always flips the light query.
    const query = window.matchMedia(SYSTEM_LIGHT);
    query.addEventListener('change', applyTheme);
    const unsubscribe = subscribe(applyTheme);
    return () => {
      query.removeEventListener('change', applyTheme);
      unsubscribe();
    };
  }, []);
  return null;
}
