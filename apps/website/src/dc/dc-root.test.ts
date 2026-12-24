import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { lookup, renderNodes, resolveParts } from './dc-root';
import type { DcNode } from './types';

const html = (nodes: readonly DcNode[], scope: Record<string, unknown>) =>
  renderToStaticMarkup(createElement('div', null, ...renderNodes(nodes, scope)));

describe('lookup', () => {
  it('reads paths and literals', () => {
    expect(lookup('a.b', { a: { b: 2 } })).toBe(2);
    expect(lookup('a.b', {})).toBeUndefined();
    expect(lookup('false', {})).toBe(false);
    expect(lookup('3', {})).toBe(3);
    expect(lookup("'x'", {})).toBe('x');
  });
});

describe('resolveParts', () => {
  it('keeps the value of a lone binding and joins anything else as text', () => {
    const fn = () => undefined;
    expect(resolveParts([{ b: 'fn' }], { fn })).toBe(fn);
    expect(resolveParts(['color: red; ', { b: 'extra' }], { extra: 'top: 0' })).toBe(
      'color: red; top: 0',
    );
    expect(resolveParts(['n=', { b: 'missing' }], {})).toBe('n=');
  });
});

describe('renderNodes', () => {
  it('renders sc-if and sc-for', () => {
    const nodes: DcNode[] = [
      { if: 'show', c: ['shown'] },
      { if: 'hide', c: ['hidden'] },
      { for: 'items', as: 'it', c: [{ el: 'i', c: [{ x: [{ b: 'it.name' }, { b: '$index' }] }] }] },
    ];
    expect(html(nodes, { show: true, hide: false, items: [{ name: 'a' }, { name: 'b' }] })).toBe(
      '<div>shown<i><span class="sc-interp">a</span><span class="sc-interp">0</span></i>' +
        '<i><span class="sc-interp">b</span><span class="sc-interp">1</span></i></div>',
    );
  });

  it('renders bound text in spans and leaves out empty and boolean values', () => {
    const nodes: DcNode[] = [{ x: ['n=', { b: 'n' }, ' ', { b: 'no' }, { b: 'missing' }] }];
    expect(html(nodes, { n: 3, no: false })).toBe('<div>n=<span class="sc-interp">3</span> </div>');
  });

  it('binds attributes and styles', () => {
    const nodes: DcNode[] = [
      {
        el: 'button',
        a: {
          class: [{ b: 'cls' }],
          style: ['color: red; ', { b: 'rot' }],
          'aria-expanded': [{ b: 'exp' }],
        },
        c: ['Go'],
      },
    ];
    expect(html(nodes, { cls: 'nl', rot: 'transform: rotate(180deg)', exp: 'true' })).toBe(
      '<div><button class="nl" style="color:red;transform:rotate(180deg)" aria-expanded="true">Go</button></div>',
    );
  });

  it('renders site links as links and leaves other links alone', () => {
    const nodes: DcNode[] = [
      { el: 'a', a: { href: '/flows' }, c: ['Flows'] },
      { el: 'a', a: { href: [{ b: '$appUrl' }] }, c: ['Sign in'] },
    ];
    expect(html(nodes, { $appUrl: 'https://app.example.test' })).toBe(
      '<div><a href="/flows">Flows</a><a href="https://app.example.test">Sign in</a></div>',
    );
  });
});
