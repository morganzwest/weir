import { describe, expect, it } from 'vitest';
import {
  filterPalette,
  isApplePlatform,
  keyboardShortcuts,
  type PaletteEntry,
  parseSidebarCookie,
  parseThemePreference,
  shortcut,
  themeIsDark,
} from './shell-prefs';

describe('theme preference (FR-123, DECISIONS shell#2)', () => {
  it('accepts light, dark and system; anything else follows the system', () => {
    expect(parseThemePreference('light')).toBe('light');
    expect(parseThemePreference('dark')).toBe('dark');
    expect(parseThemePreference('system')).toBe('system');
    expect(parseThemePreference(null)).toBe('system');
    expect(parseThemePreference('DARK')).toBe('system');
  });

  it('resolves system against the operating system preference, Weir dark when it has none (D-206)', () => {
    expect(themeIsDark('system', 'dark')).toBe(true);
    expect(themeIsDark('system', 'light')).toBe(false);
    expect(themeIsDark('system', null)).toBe(true);
    expect(themeIsDark('light', 'dark')).toBe(false);
    expect(themeIsDark('light', null)).toBe(false);
    expect(themeIsDark('dark', 'light')).toBe(true);
  });
});

describe('sidebar cookie', () => {
  it('is collapsed only when the cookie says so', () => {
    expect(parseSidebarCookie('collapsed')).toBe(true);
    expect(parseSidebarCookie('expanded')).toBe(false);
    expect(parseSidebarCookie(undefined)).toBe(false);
    expect(parseSidebarCookie('1')).toBe(false);
  });
});

describe('platform shortcuts (DECISIONS shell#6)', () => {
  it('detects Apple platforms from client hints or the user agent', () => {
    expect(isApplePlatform(null, '"macOS"')).toBe(true);
    expect(isApplePlatform(null, '"Windows"')).toBe(false);
    expect(
      isApplePlatform(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140',
        null,
      ),
    ).toBe(true);
    expect(isApplePlatform('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)', null)).toBe(true);
    expect(isApplePlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', null)).toBe(false);
    expect(isApplePlatform('Mozilla/5.0 (X11; Linux x86_64)', null)).toBe(false);
    expect(isApplePlatform(null, null)).toBe(false);
  });

  it('writes ⌘ on Apple platforms and Ctrl elsewhere', () => {
    expect(shortcut(true, 'K')).toBe('⌘K');
    expect(shortcut(false, 'K')).toBe('Ctrl K');
    expect(shortcut(true, 'Z', { shift: true })).toBe('⌘⇧Z');
    expect(shortcut(false, 'Z', { shift: true })).toBe('Ctrl Shift Z');
  });

  it('lists the shortcuts in two groups with the platform modifier, builder keys included', () => {
    const rows = keyboardShortcuts(false);
    expect(rows.map((row) => [row.group, row.keys.join(' / '), row.description])).toEqual([
      ['Everywhere', 'Ctrl K', 'Search and commands'],
      ['Everywhere', '[', 'Show or hide the side panel'],
      ['Everywhere', 'Esc', 'Close dialog, sheet or menu'],
      ['Flow builder', 'Ctrl S', 'Save flow draft'],
      ['Flow builder', 'Ctrl Z / Ctrl Shift Z / Ctrl Y', 'Undo / redo on the canvas'],
      ['Flow builder', 'Ctrl D', 'Duplicate selected step'],
      ['Flow builder', 'Ctrl A', 'Select all steps'],
      ['Flow builder', 'Ctrl C / Ctrl X / Ctrl V', 'Copy, cut or paste steps'],
      ['Flow builder', 'F2', 'Rename selected step'],
      ['Flow builder', 'Delete / Backspace', 'Remove selected step or connection'],
      ['Flow builder', 'Shift 1', 'Fit the canvas to the screen'],
      ['Flow builder', 'Shift 0', 'Zoom to 100%'],
      ['Flow builder', 'Enter', 'Select a focused step'],
    ]);
    const mac = keyboardShortcuts(true);
    expect(mac[0]).toEqual({
      group: 'Everywhere',
      keys: ['⌘K'],
      description: 'Search and commands',
    });
    expect(mac.find((row) => row.description === 'Zoom to 100%')?.keys).toEqual(['⇧0']);
  });
});

describe('filterPalette (prototype shell §3.8)', () => {
  const entries: PaletteEntry[] = [
    { id: 'p1', group: 'Pages', label: 'Overview' },
    { id: 'p2', group: 'Pages', label: 'Audit ledger' },
    { id: 'a1', group: 'Actions', label: 'Use dark theme' },
    { id: 'p3', group: 'Pages', label: 'Events' },
  ];

  it('groups everything in the given group order for an empty query', () => {
    expect(filterPalette(entries, '  ', ['Pages', 'Actions'])).toEqual([
      { group: 'Pages', entries: [entries[0], entries[1], entries[3]] },
      { group: 'Actions', entries: [entries[2]] },
    ]);
  });

  it('matches a case-insensitive substring of the label and drops empty groups', () => {
    expect(filterPalette(entries, 'LEDG', ['Pages', 'Actions'])).toEqual([
      { group: 'Pages', entries: [entries[1]] },
    ]);
    expect(filterPalette(entries, 'e', ['Actions', 'Pages']).map((g) => g.group)).toEqual([
      'Actions',
      'Pages',
    ]);
    expect(filterPalette(entries, 'zzz', ['Pages', 'Actions'])).toEqual([]);
  });

  it('keeps entries the server matched (by ID) whatever their label says', () => {
    const run = { id: 'run:1', group: 'Runs', label: 'Late checkout', matched: true };
    expect(filterPalette([...entries, run], 'run_01', ['Pages', 'Runs'])).toEqual([
      { group: 'Runs', entries: [run] },
    ]);
  });

  it('caps the results at 40 in total', () => {
    const many = Array.from({ length: 50 }, (_, i) => ({
      id: `x${i}`,
      group: 'Pages',
      label: `Page ${i}`,
    }));
    const groups = filterPalette(many, 'page', ['Pages']);
    expect(groups[0]?.entries).toHaveLength(40);
  });
});
