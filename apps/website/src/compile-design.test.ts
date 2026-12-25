import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compilePage,
  linksToUnlisted,
  pathFor,
  toParts,
  UNLISTED,
  // @ts-expect-error: a plain Node script without type declarations
} from '../scripts/compile-design.mjs';

const designDir = path.join(import.meta.dirname, '..', 'design');

const page = (body: string, script = 'class Component extends DCLogic {}') => `<!doctype html>
<html><head><title>T</title></head><body>
<x-dc><helmet><style>.a{color:red}</style></helmet>${body}</x-dc>
<script type="text/x-dc" data-dc-script data-props='{"cursor":{"default":"Gate arrow"},"$preview":{"width":1}}'>${script}</script>
</body></html>`;

const known = new Set(['Main', 'Flows', 'Not-Found']);

describe('compile-design', () => {
  it('splits text into static parts and bindings', () => {
    expect(toParts('a {{ x }} b {{y.z}}')).toEqual(['a ', { b: 'x' }, ' b ', { b: 'y.z' }]);
  });

  it('maps design files to site paths', () => {
    expect(pathFor('Main')).toBe('/');
    expect(pathFor('API-Reference')).toBe('/api-reference');
    expect(pathFor('Not-Found')).toBeNull();
  });

  it('compiles the template, style sheet, props and title', () => {
    const { page: out, logic } = compilePage(
      'X',
      page(
        '<div class="{{ cls }}"><sc-if value="{{ open }}" hint-placeholder-val="{{ false }}">Hi</sc-if></div>',
      ),
      known,
    );
    expect(out.title).toBe('T');
    expect(out.css).toBe('.a{color:red}');
    expect(out.props).toEqual({ cursor: 'Gate arrow' });
    expect(out.nodes).toEqual([
      { el: 'div', a: { class: [{ b: 'cls' }] }, c: [{ if: 'open', c: ['Hi'] }] },
    ]);
    expect(logic).toContain('class Component extends DCLogic');
  });

  it('rewrites links between design pages and leaves other links alone', () => {
    const { page: out } = compilePage(
      'X',
      page('<a href="Flows.dc.html#x">F</a><a href="Main.dc.html">H</a><a href="#top">T</a>'),
      known,
    );
    expect(out.nodes).toEqual([
      { el: 'a', a: { href: '/flows#x' }, c: ['F'] },
      { el: 'a', a: { href: '/' }, c: ['H'] },
      { el: 'a', a: { href: '#top' }, c: ['T'] },
    ]);
  });

  it('leaves out links to unlisted pages, such as Careers while it has no open role (D-339)', () => {
    expect(UNLISTED.has('Careers')).toBe(true);
    expect(linksToUnlisted('Careers.dc.html')).toBe(true);
    expect(linksToUnlisted('Flows.dc.html')).toBe(false);
    const { page: out } = compilePage(
      'X',
      page('<nav><a href="Careers.dc.html">C</a><a href="Flows.dc.html">F</a></nav>'),
      known,
    );
    expect(out.nodes).toEqual([{ el: 'nav', c: [{ el: 'a', a: { href: '/flows' }, c: ['F'] }] }]);
  });

  it('drops line-break-only text and keeps text with spaces, as the design runtime does', () => {
    const { page: out } = compilePage('X', page('<pre><b>a</b>\n<b>b</b> <b>c</b></pre>'), known);
    expect(out.nodes).toEqual([
      { el: 'pre', c: [{ el: 'b', c: ['a'] }, { el: 'b', c: ['b'] }, ' ', { el: 'b', c: ['c'] }] },
    ]);
  });

  it('refuses a page without the expected logic class', () => {
    expect(() => compilePage('X', page('<div></div>', 'class Other {}'), known)).toThrow(/DCLogic/);
  });

  it('links every design page to pages that exist, and never to a sign-in or sign-up', () => {
    const files = readdirSync(designDir).filter((f) => f.endsWith('.dc.html'));
    const names = new Set(files);
    for (const f of files) {
      const html = readFileSync(path.join(designDir, f), 'utf8');
      const missing = [...html.matchAll(/href="([A-Za-z0-9-]+\.dc\.html)/g)]
        .map((m) => m[1] as string)
        .filter((target) => !names.has(target));
      expect(missing, f).toEqual([]);
      expect(html.match(/<(main|footer)[ >]/g), f).toHaveLength(2);
      expect(html, f).not.toMatch(/create (an|your) account<|sign up<|sign in<\/a>/i);
    }
  });

  it('compiles every design page', () => {
    const files = readdirSync(designDir).filter((f) => f.endsWith('.dc.html'));
    expect(files.length).toBeGreaterThan(0);
    const all = new Set(files.map((f) => f.slice(0, -'.dc.html'.length)));
    for (const f of files) {
      const html = readFileSync(path.join(designDir, f), 'utf8');
      expect(() => compilePage(f, html, all), f).not.toThrow();
    }
  });
});
