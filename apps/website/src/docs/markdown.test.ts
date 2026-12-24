import { describe, expect, it } from 'vitest';
import { wantsMarkdown } from '../proxy';
import { aiPrompt } from './client';
import {
  apiMarkdown,
  llmsTxt,
  markdownPages,
  markdownPath,
  mdxToMarkdown,
  metaOf,
  siteUrl,
} from './markdown';

const SITE = 'https://docs.example';

describe('siteUrl', () => {
  it('prefers NEXT_PUBLIC_SITE_URL, then the console address without app., then weir.morganwest.me', () => {
    expect(siteUrl({ NEXT_PUBLIC_SITE_URL: 'https://x.dev/' })).toBe('https://x.dev');
    expect(siteUrl({ NEXT_PUBLIC_APP_URL: 'https://app.weir.example' })).toBe(
      'https://weir.example',
    );
    expect(siteUrl({ NEXT_PUBLIC_APP_URL: 'http://127.0.0.1:3000' })).toBe(
      'https://weir.morganwest.me',
    );
  });
});

describe('markdownPath', () => {
  it('adds .md to a page path', () => {
    expect(markdownPath('/docs')).toBe('/docs.md');
    expect(markdownPath('/guides/a-b/')).toBe('/guides/a-b.md');
  });
});

describe('mdxToMarkdown', () => {
  it('drops meta, turns components into Markdown and leaves code alone', () => {
    const source = [
      'export const meta = {',
      "  description: 'D',",
      "  updated: '2026-12-13',",
      '};',
      '',
      'Intro with a [link](/docs/flows#triggers) and [API](/api-reference).',
      '',
      `<Chain items={['a', { label: 'b', kind: 'person' }]} />`,
      '',
      '<Callout title="Heads up" tone="warning">',
      '',
      'Careful.',
      '',
      '</Callout>',
      '',
      '<Steps>',
      '<Step title="Do it">',
      '',
      '```ts title="x.ts"',
      '<Callout>not a component</Callout>',
      '```',
      '',
      '</Step>',
      '</Steps>',
      '',
      `<Checklist items={['one', 'two']} />`,
      '',
      '<Cards>',
      '<Card href="/guides/g" title="G" icon="book">Text</Card>',
      '</Cards>',
    ].join('\n');
    expect(mdxToMarkdown(source, SITE)).toBe(
      [
        `Intro with a [link](${SITE}/docs/flows.md#triggers) and [API](${SITE}/api-reference.md).`,
        '',
        'Flow: a → b (person)',
        '',
        '> **Heads up**',
        '>',
        '> Careful.',
        '',
        '### Step 1: Do it',
        '',
        '```ts',
        '<Callout>not a component</Callout>',
        '```',
        '',
        '- [ ] one',
        '- [ ] two',
        '',
        `- [G](${SITE}/guides/g.md): Text`,
        '',
      ].join('\n'),
    );
  });

  it('reads the meta object', () => {
    expect(metaOf("export const meta = {\n  title: 'T',\n  minutes: 5,\n};\n")).toEqual({
      title: 'T',
      minutes: 5,
    });
  });
});

describe('the built docs as Markdown', () => {
  const pages = markdownPages(SITE);

  it('has a twin for every docs page and guide, with no MDX left in it', () => {
    expect(pages.length).toBeGreaterThan(20);
    for (const p of pages) {
      const md = p.markdown();
      expect(md.startsWith('---\ntitle:'), p.path).toBe(true);
      expect(md, p.path).not.toMatch(/^export const meta/m);
      // Component tags outside code blocks would mean the converter missed one.
      const prose = md.replace(/```[\s\S]*?```/g, '');
      expect(prose, p.path).not.toMatch(
        /^\s*<\/?(Callout|Steps?|Cards?|Chain|Checklist|CodeTabs)\b/m,
      );
    }
  });

  it('lists every page in llms.txt', () => {
    const txt = llmsTxt(pages, apiMarkdown(SITE).description, SITE);
    expect(txt.startsWith('# Weir\n\n> ')).toBe(true);
    for (const p of pages) expect(txt).toContain(`(${SITE}${markdownPath(p.path)})`);
    expect(txt).toContain(`(${SITE}/api-reference.md)`);
  });

  it('includes every API operation in the API reference', () => {
    expect(apiMarkdown(SITE).markdown).toMatch(
      /`POST https:\/\/api\.your-domain\.example\/v1\/events`/,
    );
  });
});

describe('content negotiation and the AI prompt', () => {
  it('serves Markdown only when the client asks for it', () => {
    expect(wantsMarkdown('text/markdown')).toBe(true);
    expect(wantsMarkdown('text/plain, text/markdown;q=0.9')).toBe(true);
    expect(wantsMarkdown('text/html,application/xhtml+xml,*/*;q=0.8')).toBe(false);
    expect(wantsMarkdown(null)).toBe(false);
  });

  it('points the chat at the Markdown twin', () => {
    expect(aiPrompt(`${SITE}/docs/flows.md`)).toContain(`${SITE}/docs/flows.md`);
  });
});
