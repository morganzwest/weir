import { readFileSync } from 'node:fs';
import * as lucide from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { getStatusStyle, isStatus, STATUS_MAP, STATUS_TONES, STATUSES } from './status-map';

const lucideExports = new Map<string, unknown>(Object.entries(lucide));

const toPascal = (kebab: string) =>
  kebab
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Rows of the status table in docs/prototype-notes/shell-core.md §5.1. */
function prototypeStatusRows() {
  const notes = readFileSync(
    new URL('../../../../docs/prototype-notes/shell-core.md', import.meta.url),
    'utf8',
  );
  const section = notes.split('### 5.1 Status map')[1]?.split('\n## ')[0] ?? '';
  return section
    .split('\n')
    .filter((line) => /^\| [a-z_]+ \|/.test(line))
    .map((line) => {
      const [status = '', style = '', icon = '', word = '', spin = ''] = line
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      return { status, style, icon, word, spin: spin === 'yes' };
    });
}

describe('status map', () => {
  const rows = prototypeStatusRows();

  it('reads the prototype status table', () => {
    expect(rows.length).toBeGreaterThanOrEqual(23);
  });

  it.each(rows)('styles $status exactly as the prototype does', (row) => {
    expect(isStatus(row.status)).toBe(true);
    const style = getStatusStyle(row.status);
    expect(style.tone).toBe(row.style);
    // Compare components, not names: lucide keeps renamed icons as aliases (shield-alert).
    expect(style.icon).toBe(lucideExports.get(toPascal(row.icon)));
    expect(style.label).toBe(row.word);
    expect(style.spin).toBe(row.spin);
  });

  it.each([
    ['deprecated', 'secondary', 'Deprecated'],
    ['withdrawn', 'secondary', 'Withdrawn'],
    ['sla_breached', 'danger', 'Past SLA'],
    ['memoised', 'secondary', 'Memoised'],
    ['indexing', 'info', 'Indexing'],
    ['indexed', 'success', 'Indexed'],
    ['failed', 'danger', 'Failed'],
    ['set_up', 'success', 'Set up'],
    ['not_set_up', 'secondary', 'Not set up'],
    ['needs_key', 'warning', 'Needs an API key'],
  ])('includes the console status %s', (status, tone, label) => {
    expect(isStatus(status)).toBe(true);
    expect(getStatusStyle(status)).toMatchObject({ tone, label });
  });

  it('gives every status an icon, a word and a known tone', () => {
    for (const status of STATUSES) {
      const style = STATUS_MAP[status];
      expect(STATUS_TONES).toContain(style.tone);
      expect(typeof style.icon).toBe('object');
      expect(style.label.length).toBeGreaterThan(0);
      // Sentence case: capital first letter, no Title Case beyond acronyms (SLA).
      expect(style.label).toMatch(/^[A-Z][a-z]*( ([a-z]+|SLA|API))*$/);
    }
  });

  it('uses a distinct word for every status', () => {
    const labels = STATUSES.map((status) => STATUS_MAP[status].label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('spins only in-progress states', () => {
    const spinning = STATUSES.filter((status) => STATUS_MAP[status].spin).sort();
    expect(spinning).toEqual(['indexing', 'retrying', 'running']);
  });

  it('falls back to a secondary circle with the raw word for unknown statuses', () => {
    const style = getStatusStyle('on_hold');
    expect(style).toMatchObject({ tone: 'secondary', label: 'On hold', spin: false });
    expect(style.icon).toBe(lucide.Circle);
    expect(isStatus('toString')).toBe(false);
  });
});
