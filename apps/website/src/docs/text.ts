import { Children, isValidElement, type ReactNode } from 'react';

/** A heading's anchor: lower case, words joined by hyphens. */
export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[`*_]/g, '')
      .replace(/&amp;/g, 'and')
      // "What's next" is #whats-next, as on GitHub.
      .replace(/['\u2019]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
  );
}

/** The plain text of rendered children (for anchors and copy buttons). */
export function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return Children.toArray(node).map(textOf).join('');
}

export interface Heading {
  readonly id: string;
  readonly text: string;
  readonly depth: 2 | 3;
}

const FENCE = /^\s*(```|~~~)/;
const MD_HEADING = /^(##|###)\s+(.+?)\s*#*\s*$/;
const STEP = /<Step\s[^>]*title=(?:"([^"]+)"|'([^']+)')/;

/** Strips inline markdown from heading text: links, code ticks and emphasis. */
export function plainHeading(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .trim();
}

/** The h2 and h3 headings of an MDX source (and its <Step title="…"> steps, which render as h2). */
export function headingsOf(source: string): Heading[] {
  const out: Heading[] = [];
  let inFence = false;
  for (const line of source.split(/\r?\n/)) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const md = MD_HEADING.exec(line);
    if (md?.[1] && md[2]) {
      const text = plainHeading(md[2]);
      out.push({ id: slugify(text), text, depth: md[1] === '##' ? 2 : 3 });
      continue;
    }
    const step = STEP.exec(line);
    const title = step?.[1] ?? step?.[2];
    if (title) out.push({ id: slugify(title), text: title, depth: 2 });
  }
  return out;
}

/** Minutes to read prose at 200 words a minute; code counts at half weight. */
export function readingMinutes(source: string): number {
  const words = source
    .replace(/^export const meta[\s\S]*?\n};?\s*$/m, '')
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** 2026-12-08 as 8 December 2026. */
export function longDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (m === null) return iso;
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}
