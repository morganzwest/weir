import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// D-206: the Weir light and Weir dark token sets must meet WCAG 2.2 AA in both themes: 4.5:1 for
// text (1.4.3) and 3:1 for UI parts and graphics such as control borders, focus rings, chart marks
// and the live dot (1.4.11). The pairs are the ones the console actually renders.

const css = ['./globals.css', './tokens.css']
  .map((file) => readFileSync(new URL(file, import.meta.url), 'utf8'))
  .join('\n');

function block(selector: ':root' | '.dark'): Record<string, string> {
  const vars: Record<string, string> = {};
  const pattern = new RegExp(`^${selector.replace('.', '\\.')} \\{([^}]*)\\}`, 'gm');
  for (const match of css.matchAll(pattern)) {
    for (const [, name, value] of (match[1] ?? '').matchAll(/--([a-z0-9-]+):\s*(#[0-9a-f]{6});/g)) {
      if (name && value) vars[name] = value;
    }
  }
  return vars;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r = 0, g = 0, b = 0] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ['background', 'card', 'muted', 'popover', 'head'];
const TEXT_ON_SURFACES = [
  'foreground',
  'muted-foreground',
  'agent',
  'success',
  'warning',
  'danger',
  'info',
  'approval',
  ...['keyword', 'string', 'number', 'literal', 'key', 'call', 'comment'].map((t) => `code-${t}`),
];

const TEXT_PAIRS: [string, string][] = [
  ...TEXT_ON_SURFACES.flatMap((fg) => SURFACES.map((bg): [string, string] => [fg, bg])),
  ['foreground', 'accent'],
  ['muted-foreground', 'accent'],
  ['primary-foreground', 'primary'],
  ['secondary-foreground', 'secondary'],
  ['sidebar-foreground', 'sidebar'],
  ['muted-foreground', 'sidebar'],
  ['sidebar-foreground', 'sidebar-accent'],
  ['muted-foreground', 'sidebar-accent'],
  ['nav-current-foreground', 'nav-current'],
  // D-354: the section rail.
  ['rail-foreground', 'rail'],
  ['rail-muted', 'rail'],
  ['rail-foreground', 'rail-hover'],
  ['rail-foreground', 'rail-current'],
  ['ember-foreground', 'ember'],
  ['agent', 'agent-bg'],
  ['success', 'success-bg'],
  ['warning', 'warning-bg'],
  ['danger', 'danger-bg'],
  ['info', 'info-bg'],
  ['approval', 'approval-bg'],
  ['ember-foreground', 'ember'],
  ['selection-foreground', 'selection'],
  ...['trigger', 'action', 'code', 'agent', 'control', 'human', 'emit'].map(
    (node): [string, string] => [`node-${node}-fg`, `node-${node}`],
  ),
];

const UI_PAIRS: [string, string][] = [
  ...['background', 'card', 'sidebar'].flatMap((bg): [string, string][] => [
    ['input', bg],
    ['ring', bg],
    ['live', bg],
  ]),
  ['nav-current-icon', 'nav-current'],
  ['nav-current-bar', 'sidebar'],
  ['rail-current-icon', 'rail-current'],
  ['ember', 'rail'],
  ['rail-ring', 'rail'],
  ['rail-ring', 'rail-current'],
  ['logo-dot', 'sidebar'],
  ['logo-ink', 'sidebar'],
  ...[1, 2, 3, 4, 5].map((n): [string, string] => [`chart-${n}`, 'card']),
];

describe.each([
  ['Weir light', block(':root')],
  ['Weir dark', { ...block(':root'), ...block('.dark') }],
])('%s contrast (D-206, WCAG 2.2 AA)', (_theme, tokens) => {
  const value = (name: string) => {
    const hex = tokens[name];
    if (!hex) throw new Error(`token --${name} is missing`);
    return hex;
  };

  it.each(TEXT_PAIRS)('text --%s on --%s is at least 4.5:1', (fg, bg) => {
    expect(contrast(value(fg), value(bg))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(UI_PAIRS)('UI --%s on --%s is at least 3:1', (fg, bg) => {
    expect(contrast(value(fg), value(bg))).toBeGreaterThanOrEqual(3);
  });

  it('white text on --destructive (destructive buttons) is at least 4.5:1', () => {
    expect(contrast('#ffffff', value('destructive'))).toBeGreaterThanOrEqual(4.5);
  });
});
