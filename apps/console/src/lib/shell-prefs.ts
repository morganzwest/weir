// App shell preferences and helpers (T1.3, FR-123): theme, sidebar state, platform shortcut
// glyphs and command palette filtering. Pure, for the shell's client components and unit tests.

// --- Theme (DECISIONS Appendix A shell#2: Light, Dark, System) -------------------------------

export type ThemePreference = 'light' | 'dark' | 'system';

/** localStorage key, as in the prototype; absent means "follow the system". */
export const THEME_STORAGE_KEY = 'weir.theme';

export function parseThemePreference(value: string | null | undefined): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** The operating system's colour scheme, or null when the browser reports no preference. */
export type SystemScheme = 'light' | 'dark' | null;

/**
 * Whether the console is dark. 'system' follows the operating system; with no system preference
 * Weir is dark, because the brand is dark first (D-206).
 */
export function themeIsDark(preference: ThemePreference, system: SystemScheme): boolean {
  if (preference !== 'system') return preference === 'dark';
  return system !== 'light';
}

/** The system scheme from `matchMedia`, for the browser. */
export function systemScheme(matchMedia: (query: string) => { matches: boolean }): SystemScheme {
  if (matchMedia('(prefers-color-scheme: light)').matches) return 'light';
  if (matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
  return null;
}

// --- Sidebar ----------------------------------------------------------------------------------

/** Cookie holding the desktop sidebar state, read on the server so the first paint is right. */
export const SIDEBAR_COOKIE = 'weir.sidebar';

export function parseSidebarCookie(value: string | undefined): boolean {
  return value === 'collapsed';
}

// --- Platform shortcuts (DECISIONS shell#6: ⌘ on Apple platforms, Ctrl elsewhere) -------------

/** From the `Sec-CH-UA-Platform` client hint when sent, else the User-Agent. */
export function isApplePlatform(userAgent: string | null, platformHint: string | null): boolean {
  if (platformHint) return /^"?(macOS|iOS)"?$/i.test(platformHint.trim());
  return userAgent ? /\b(Macintosh|Mac OS X|iPhone|iPad|iPod)\b/.test(userAgent) : false;
}

export function shortcut(isMac: boolean, key: string, options: { shift?: boolean } = {}): string {
  if (isMac) return `⌘${options.shift ? '⇧' : ''}${key}`;
  return `Ctrl ${options.shift ? 'Shift ' : ''}${key}`;
}

export type ShortcutGroup = 'Everywhere' | 'Flow builder';

export interface ShortcutRow {
  group: ShortcutGroup;
  keys: string[];
  description: string;
}

/** Shift plus a key with no modifier: ⇧1 on Apple platforms, Shift 1 elsewhere. */
function shifted(isMac: boolean, key: string): string {
  return isMac ? `⇧${key}` : `Shift ${key}`;
}

/**
 * The keyboard shortcuts dialog (prototype shell §3.6), grouped, with the flow builder's full set
 * (lib/flow-builder/shortcuts.ts, D-157) so every key it handles can be discovered.
 */
export function keyboardShortcuts(isMac: boolean): ShortcutRow[] {
  const everywhere = (keys: string[], description: string): ShortcutRow => ({
    group: 'Everywhere',
    keys,
    description,
  });
  const builder = (keys: string[], description: string): ShortcutRow => ({
    group: 'Flow builder',
    keys,
    description,
  });
  return [
    everywhere([shortcut(isMac, 'K')], 'Search and commands'),
    everywhere(['['], 'Show or hide the side panel'),
    everywhere(['Esc'], 'Close dialog, sheet or menu'),
    builder([shortcut(isMac, 'S')], 'Save flow draft'),
    builder(
      [shortcut(isMac, 'Z'), shortcut(isMac, 'Z', { shift: true }), shortcut(isMac, 'Y')],
      'Undo / redo on the canvas',
    ),
    builder([shortcut(isMac, 'D')], 'Duplicate selected step'),
    builder([shortcut(isMac, 'A')], 'Select all steps'),
    builder(
      [shortcut(isMac, 'C'), shortcut(isMac, 'X'), shortcut(isMac, 'V')],
      'Copy, cut or paste steps',
    ),
    builder(['F2'], 'Rename selected step'),
    builder(['Delete', 'Backspace'], 'Remove selected step or connection'),
    builder([shifted(isMac, '1')], 'Fit the canvas to the screen'),
    builder([shifted(isMac, '0')], 'Zoom to 100%'),
    builder(['Enter'], 'Select a focused step'),
  ];
}

// --- Command palette (prototype shell §3.8) ---------------------------------------------------

export interface PaletteEntry {
  id: string;
  group: string;
  label: string;
  /** Already matched by the server search (T6.5): kept whatever its label says. */
  matched?: boolean;
}

export interface PaletteGroup<T extends PaletteEntry> {
  group: string;
  entries: T[];
}

/** At most this many results in total (prototype). */
const PALETTE_LIMIT = 40;

/**
 * Case-insensitive substring match on the label (server-matched entries always stay), grouped in
 * `groupOrder`; empty groups are left out and the total is capped at 40.
 */
export function filterPalette<T extends PaletteEntry>(
  entries: readonly T[],
  query: string,
  groupOrder: readonly string[],
): PaletteGroup<T>[] {
  const needle = query.trim().toLocaleLowerCase('en-GB');
  let remaining = PALETTE_LIMIT;
  const groups: PaletteGroup<T>[] = [];
  for (const group of groupOrder) {
    if (remaining === 0) break;
    const matches = entries
      .filter(
        (entry) =>
          entry.group === group &&
          (entry.matched === true ||
            needle === '' ||
            entry.label.toLocaleLowerCase('en-GB').includes(needle)),
      )
      .slice(0, remaining);
    remaining -= matches.length;
    if (matches.length > 0) groups.push({ group, entries: matches });
  }
  return groups;
}
