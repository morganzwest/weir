import { describe, expect, it } from 'vitest';
import { initials, postJsonLd, postPath } from './blog';
import {
  authorUrl,
  FAQ_HEADING,
  loadPost,
  loadPosts,
  type PostMeta,
  postMetaProblems,
  postSlugs,
} from './content';
import { faqMarkdown, markdownPages } from './markdown';

const SITE = 'https://weir.example';
// Compiling every post takes seconds, and CI runs the whole repo's tests at once.
const COMPILE_TIMEOUT_MS = 60_000;

const META: PostMeta = {
  title: 'A post',
  description: 'A short description.',
  summary: 'A longer summary.',
  category: 'Security',
  date: '2026-12-02',
  updated: '2026-12-13',
  author: 'Ada Lovelace',
  faq: [{ q: 'Why?', a: 'Because.' }],
};

describe('postMetaProblems', () => {
  it('accepts complete meta', () => {
    expect(postMetaProblems(META)).toEqual([]);
  });

  it('names what is missing or wrong', () => {
    expect(
      postMetaProblems({
        ...META,
        title: '',
        description: 'x'.repeat(161),
        date: '2 December 2026',
        faq: [{ q: 'Why?', a: '' }],
      }),
    ).toEqual([
      'meta needs title',
      'description is over 160 characters',
      'date must be YYYY-MM-DD',
      'faq must be a list of { q, a }',
    ]);
    expect(postMetaProblems({ ...META, updated: '2026-12-01' })).toEqual([
      'updated is before date',
    ]);
  });
});

describe('initials', () => {
  it('takes the first letter of the first two names', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('ada  byron lovelace')).toBe('AB');
    expect(initials('Plato')).toBe('P');
  });
});

describe('authorUrl', () => {
  it("gives an author's own site, or nothing", () => {
    expect(authorUrl('Morgan West')).toBe('https://morganwest.me');
    expect(authorUrl('Ada Lovelace')).toBeUndefined();
  });
});

describe('the posts', () => {
  it(
    'compile with complete meta, newest first',
    async () => {
      const posts = await loadPosts();
      expect(posts.map((p) => p.slug).sort()).toEqual(postSlugs());
      const dates = posts.map((p) => p.meta.date);
      expect(dates).toEqual([...dates].sort().reverse());
      for (const p of posts) {
        expect(p.meta.faq.length, p.slug).toBeGreaterThan(0);
        expect(p.minutes, p.slug).toBeGreaterThan(2);
      }
    },
    COMPILE_TIMEOUT_MS,
  );

  it(
    'carry BlogPosting, BreadcrumbList and FAQPage data',
    async () => {
      const post = await loadPost(postSlugs()[0] ?? '');
      const [article, crumbs, faq] = postJsonLd(post, SITE) as Record<string, unknown>[];
      expect(article).toMatchObject({
        '@type': 'BlogPosting',
        headline: post.meta.title,
        url: `${SITE}${postPath(post.slug)}`,
        datePublished: post.meta.date,
        dateModified: post.meta.updated,
        author: { '@type': 'Person', name: post.meta.author, url: 'https://morganwest.me' },
      });
      expect(crumbs).toMatchObject({ '@type': 'BreadcrumbList' });
      expect(faq).toMatchObject({ '@type': 'FAQPage' });
      expect((faq?.mainEntity ?? []) as unknown[]).toHaveLength(post.meta.faq.length);
    },
    COMPILE_TIMEOUT_MS,
  );

  it('have a Markdown twin with the byline and the questions', () => {
    const twins = markdownPages(SITE).filter((p) => p.section === 'Blog');
    expect(twins.map((t) => t.path).sort()).toEqual(postSlugs().map(postPath));
    for (const t of twins) {
      const md = t.markdown();
      expect(md, t.path).toMatch(
        /^By \[Morgan West\]\(https:\/\/morganwest\.me\), published \d{4}-\d{2}-\d{2}/m,
      );
      expect(md, t.path).toContain(`## ${FAQ_HEADING}`);
      expect(md, t.path).toContain('This post is from the Weir blog.');
    }
  });
});

describe('faqMarkdown', () => {
  it('writes each question as a heading with its answer', () => {
    expect(faqMarkdown([{ q: 'Why?', a: 'Because.' }])).toBe(
      `## ${FAQ_HEADING}\n\n### Why?\n\nBecause.\n`,
    );
    expect(faqMarkdown([])).toBe('');
  });
});
