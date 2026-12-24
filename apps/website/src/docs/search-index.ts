// What the docs search box looks through: every docs page and its headings, every API operation
// and every guide. Built from the sources at build time; small enough to ship with each page.

import { apiOperations } from './api';
import type { SearchEntry } from './client';
import { guideSlugs, readContent, splitSteps } from './content';
import { DOCS } from './nav';
import { headingsOf } from './text';

const field = (source: string, name: string): string =>
  new RegExp(`${name}:\\s*(['"\`])([\\s\\S]*?)\\1`).exec(source)?.[2] ?? '';

let cached: SearchEntry[] | null = null;

export function searchEntries(): SearchEntry[] {
  if (cached) return cached;
  const out: SearchEntry[] = [];
  for (const doc of DOCS) {
    const source = readContent('docs', `${doc.slug === '' ? 'index' : doc.slug}.mdx`);
    const headings = headingsOf(source);
    out.push({
      title: doc.title,
      where: doc.group === 'Docs' ? 'Docs' : `Docs · ${doc.group}`,
      href: doc.href,
      terms: `${field(source, 'description')} ${headings.map((h) => h.text).join(' ')}`,
    });
    for (const h of headings) {
      out.push({
        title: h.text,
        where: `Docs · ${doc.title}`,
        href: `${doc.href}#${h.id}`,
        terms: doc.title,
      });
    }
  }
  for (const op of apiOperations()) {
    out.push({
      title: op.summary,
      where: `API reference · ${op.tag}`,
      href: `/api-reference#${op.anchor}`,
      terms: `${op.method} ${op.path} ${op.operationId} ${op.description}`,
    });
  }
  for (const slug of guideSlugs()) {
    const source = readContent('guides', `${slug}.mdx`);
    const { steps } = splitSteps(source);
    out.push({
      title: field(source, 'title'),
      where: `Guides · ${field(source, 'category')}`,
      href: `/guides/${slug}`,
      terms: `${field(source, 'summary')} ${steps.map((s) => s.title).join(' ')}`,
    });
  }
  cached = out;
  return out;
}
