'use client';

import Link from 'next/link';
import { createElement, Fragment, type ReactNode, useEffect, useReducer, useState } from 'react';
import { INSTALL_COMMAND, INSTALLER_LIVE } from '../install';
import { reactPropName, reactPropValue } from './attributes';
import type { DCLogicClass, Vals } from './dc-logic';
import type { DcNode, DcPage, Part } from './types';

/** What every design page can bind to about installing Weir (src/install.ts). */
const INSTALL = {
  $installerLive: INSTALLER_LIVE,
  $installerSoon: !INSTALLER_LIVE,
  $installCommand: INSTALL_COMMAND,
};

type Scope = Readonly<Vals>;

/**
 * Content a route puts in place of the design's data-slot elements, by slot name. Used by the
 * generated page types (src/generated), which knip does not read.
 * @public
 */
export type Slots = Readonly<Record<string, ReactNode>>;

const NUMBER = /^-?\d+(\.\d+)?$/;
const QUOTED = /^(['"]).*\1$/;

export function lookup(path: string, scope: Scope): unknown {
  if (path === 'true') return true;
  if (path === 'false') return false;
  if (path === 'null') return null;
  if (NUMBER.test(path)) return Number(path);
  if (QUOTED.test(path)) return path.slice(1, -1);
  let value: unknown = scope;
  for (const key of path.split('.')) {
    if (value === null || value === undefined) return undefined;
    value = (value as Vals)[key];
  }
  return value;
}

const asText = (value: unknown): string =>
  value === null || value === undefined ? '' : String(value);

/** A lone binding keeps its value (a handler, a list, a boolean); anything else becomes text. */
export function resolveParts(parts: readonly Part[], scope: Scope): unknown {
  const [only] = parts;
  if (parts.length === 1 && only !== undefined && typeof only !== 'string') {
    return lookup(only.b, scope);
  }
  return parts.map((p) => (typeof p === 'string' ? p : asText(lookup(p.b, scope)))).join('');
}

function renderElement(
  node: Extract<DcNode, { el: string }>,
  scope: Scope,
  key: number | undefined,
): ReactNode {
  // An element marked data-slot is replaced by the content the route gives for that slot.
  const slot = node.a?.['data-slot'];
  const slots = scope.$slots as Slots | undefined;
  if (typeof slot === 'string' && slots !== undefined && Object.hasOwn(slots, slot)) {
    return slots[slot];
  }
  const props: Vals = key === undefined ? {} : { key };
  for (const [name, raw] of Object.entries(node.a ?? {})) {
    const propName = reactPropName(node.el, name);
    if (propName === null) continue;
    const value = reactPropValue(name, typeof raw === 'string' ? raw : resolveParts(raw, scope));
    if (value !== undefined) props[propName] = value;
  }
  // The root layout rewrites server-rendered style attributes in the browser's form before React
  // hydrates (STYLE_SYNC); the values are the same, only the spelling differs.
  if (props.style !== undefined) props.suppressHydrationWarning = true;
  const children = node.c === undefined ? [] : renderNodes(node.c, scope);
  const href = props.href;
  if (node.el === 'a' && typeof href === 'string' && isPageLink(href)) {
    // Links between site pages navigate client-side; files (the press kit, the feed) load as such.
    return createElement(Link, { ...props, href }, ...children);
  }
  return createElement(node.el, props, ...children);
}

/** A link to one of the site's pages, as opposed to a file it serves or another site. */
function isPageLink(href: string): boolean {
  const path = href.split(/[?#]/)[0] ?? '';
  return href.startsWith('/') && !/.[a-z0-9]+$/i.test(path);
}

/** Text with bindings: as the design runtime does, each bound value is a span.sc-interp. */
function renderText(parts: readonly Part[], scope: Scope): ReactNode {
  const children = parts.map((part, i) => {
    if (typeof part === 'string') return part;
    const value = lookup(part.b, scope);
    if (value === null || value === undefined || typeof value === 'boolean') return null;
    return createElement('span', { key: i, className: 'sc-interp' }, String(value));
  });
  return createElement(Fragment, null, ...children);
}

export function renderNodes(nodes: readonly DcNode[], scope: Scope): ReactNode[] {
  const out: ReactNode[] = [];
  for (const node of nodes) {
    if (typeof node === 'string') out.push(node);
    else if ('x' in node) out.push(renderText(node.x, scope));
    else if ('if' in node) {
      if (lookup(node.if, scope))
        out.push(createElement(Fragment, null, ...renderNodes(node.c, scope)));
    } else if ('for' in node) {
      const list = lookup(node.for, scope);
      if (Array.isArray(list)) {
        out.push(
          list.map((item: unknown, i) =>
            createElement(
              Fragment,
              { key: i },
              ...renderNodes(node.c, { ...scope, [node.as]: item, $index: i }),
            ),
          ),
        );
      }
    } else out.push(renderElement(node, scope, undefined));
  }
  return out;
}

/**
 * Renders one design page: its style sheet, then its template bound to its logic's values.
 * @public Imported by the generated page modules (src/generated).
 */
export function DcRoot({
  page,
  Logic,
  slots,
}: {
  page: DcPage;
  Logic: DCLogicClass;
  slots?: Slots;
}) {
  const [logic] = useState(
    () =>
      new Logic({ ...page.props, installerLive: INSTALLER_LIVE, installCommand: INSTALL_COMMAND }),
  );
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    logic.connect(rerender);
    return () => logic.connect(null);
  }, [logic]);
  const scope: Scope = { ...logic.renderVals(), ...INSTALL, $slots: slots };
  return (
    <>
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: the page's own style sheet, compiled from design/ at build time */}
      <style dangerouslySetInnerHTML={{ __html: page.css }} />
      {createElement(Fragment, null, ...renderNodes(page.nodes, scope))}
    </>
  );
}
