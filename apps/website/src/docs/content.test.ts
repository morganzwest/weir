import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTENT_DIR, guideSlugs, loadDoc, loadGuide, postSlugs, splitSteps } from './content';
import { DOCS } from './nav';

describe('splitSteps', () => {
  it('starts a step at each ## heading outside code', () => {
    const { preamble, steps } = splitSteps(
      [
        'export const meta = {};',
        '## One',
        'a',
        '```md',
        '## not a step',
        '```',
        '## Two',
        'b',
      ].join('\n'),
    );
    expect(preamble).toBe('export const meta = {};');
    expect(steps.map((s) => s.title)).toEqual(['One', 'Two']);
    expect(steps[0]?.body).toContain('## not a step');
  });
});

// Compiling every MDX page takes seconds, and CI runs the whole repo's tests at once.
const COMPILE_TIMEOUT_MS = 60_000;

describe('the content', () => {
  it('has a page for every docs entry and no page outside the navigation', () => {
    const files = readdirSync(path.join(CONTENT_DIR, 'docs')).map((f) => f.replace(/\.mdx$/, ''));
    const wanted = DOCS.map((d) => (d.slug === '' ? 'index' : d.slug));
    expect(files.sort()).toEqual([...wanted].sort());
  });

  it(
    'compiles every docs page with its meta',
    async () => {
      for (const d of DOCS) {
        const doc = await loadDoc(d.slug);
        expect(doc.meta.description, d.slug).toBeTruthy();
      }
    },
    COMPILE_TIMEOUT_MS,
  );

  it(
    'compiles every guide',
    async () => {
      for (const slug of guideSlugs()) {
        const g = await loadGuide(slug);
        expect(g.steps.length, slug).toBeGreaterThan(0);
      }
    },
    COMPILE_TIMEOUT_MS,
  );

  it('keeps em and en dashes out of the copy', () => {
    const all = [
      ...DOCS.map((d) => `docs/${d.slug || 'index'}.mdx`),
      ...guideSlugs().map((g) => `guides/${g}.mdx`),
      ...postSlugs().map((b) => `blog/${b}.mdx`),
    ];
    for (const f of all) {
      const text = readFileSync(path.join(CONTENT_DIR, f), 'utf8');
      expect(text.match(/[\u2013\u2014]/g), f).toBeNull();
    }
  });
});
