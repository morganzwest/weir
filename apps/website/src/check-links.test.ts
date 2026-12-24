import { describe, expect, it } from 'vitest';
// @ts-expect-error: a plain .mjs build script, typed loosely here
import { deadLinks, scan } from '../scripts/check-links.mjs';

describe('check-links', () => {
  const page = (html: string) => scan(`<html><body>${html}</body></html>`);

  it('finds links to missing pages, missing anchors and nowhere', () => {
    const pages = {
      '/': page(
        '<a href="/docs">ok</a><a href="/nope">x</a><a href="#">x</a><a href="/docs#gone">x</a>',
      ),
      '/docs': page('<h2 id="here">h</h2><a href="#here">ok</a><a href="/#top">x</a>'),
    };
    expect(deadLinks(pages).map((d: { href: string }) => d.href)).toEqual([
      '/nope',
      '#',
      '/docs#gone',
      '/#top',
    ]);
  });

  it('accepts files, redirects, other sites and mail links', () => {
    const pages = {
      '/': page(
        '<a href="/brand/kit.zip">f</a><a href="/sign-in">s</a><a href="https://x.dev">e</a><a href="mailto:a@example.com">m</a>',
      ),
    };
    expect(deadLinks(pages, new Set(['/brand/kit.zip']))).toEqual([]);
  });

  it('accepts a Markdown twin when its route handler is built', () => {
    const pages = {
      '/docs': page('<a href="/docs/quickstart.md">md</a><a href="/docs/gone.md">x</a>'),
    };
    expect(
      deadLinks(pages, new Set(['/markdown/docs/quickstart'])).map((d: { href: string }) => d.href),
    ).toEqual(['/docs/gone.md']);
  });
});
