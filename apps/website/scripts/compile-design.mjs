// Compiles the website's design pages (design/*.dc.html) into modules the Next.js app renders.
//
// A design page holds a template (<x-dc>, with {{ bindings }}, <sc-if> and <sc-for>), its style
// sheet (in <helmet>) and a logic class (<script data-dc-script>). For each page this writes
// src/generated/pages/<name>.js: a client module with the logic class and the parsed template,
// rendered by src/dc/dc-root.tsx. It also writes src/generated/routes.js, the site's routes.
//
// Links between design pages (href="Flows.dc.html") become site paths (/flows); links to the
// sign-in page go to the Weir app (NEXT_PUBLIC_APP_URL), and links to the sign-up page go to the
// app's sign-up (D-334).

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseFragment } from 'parse5';

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const designDir = path.join(appDir, 'design');
const outDir = path.join(appDir, 'src', 'generated');

const HOME = 'Main';
const NOT_FOUND = 'Not-Found';
const SIGN_IN = 'Sign-in';
const SIGN_UP = 'Sign-up';

/**
 * Design pages kept in design/ but not published (D-339): they get no route, and every link to
 * them is left out of the other pages. Careers is unlisted while it has no open role; to publish
 * it, add the role to its roles list and remove it from here.
 */
export const UNLISTED = new Set(['Careers']);

const BINDING = /\{\{\s*(.*?)\s*\}\}/g;
const DESIGN_LINK = /^([A-Za-z0-9-]+)\.dc\.html(#.*)?$/;
const TABLE_PARENTS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup', 'select']);

/** The site path of a design page, or null for the 404 page (it has no path of its own). */
export function pathFor(file) {
  if (file === HOME) return '/';
  if (file === NOT_FOUND) return null;
  return `/${file.toLowerCase()}`;
}

/** Template text to parts: static strings and { b: path } bindings. */
export function toParts(text) {
  const parts = [];
  let last = 0;
  for (const m of text.matchAll(BINDING)) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push({ b: m[1] });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

const hasBinding = (text) => text.includes('{{');

const onlyBinding = (text) => {
  const parts = toParts(text);
  const [only] = parts;
  if (parts.length !== 1 || typeof only === 'string')
    throw new Error(`expected one binding: ${text}`);
  return only.b;
};

function attrName(attr) {
  return attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
}

function rewriteHref(value, known) {
  const m = DESIGN_LINK.exec(value);
  if (m === null) return value;
  const [, file, hash = ''] = m;
  if (file === SIGN_IN) return [{ b: '$appUrl' }];
  if (file === SIGN_UP) return [{ b: '$appUrl' }, '/sign-up'];
  if (!known.has(file)) return value;
  return `${pathFor(file) ?? '/'}${hash}`;
}

/** True for a link to an unlisted design page (D-339), such as href="Careers.dc.html". */
export function linksToUnlisted(href) {
  const m = DESIGN_LINK.exec(href ?? '');
  return m !== null && UNLISTED.has(m[1]);
}

function convertChildren(parent, ctx) {
  const out = [];
  for (const child of parent.childNodes ?? []) {
    const node = convertNode(child, parent, ctx);
    if (node !== null) out.push(node);
  }
  return out;
}

function convertNode(node, parent, ctx) {
  if (node.nodeName === '#comment') return null;
  if (node.nodeName === '#text') {
    const blank = node.value.trim() === '';
    // As the design runtime does: whitespace without a space (line breaks only) is dropped.
    if (blank && (!node.value.includes(' ') || TABLE_PARENTS.has(parent.nodeName))) return null;
    return hasBinding(node.value) ? { x: toParts(node.value) } : node.value;
  }
  const tag = node.tagName;
  const attrs = Object.fromEntries(node.attrs.map((a) => [attrName(a), a.value]));
  if (tag === 'helmet') {
    for (const child of node.childNodes) {
      if (child.nodeName === 'style') ctx.css.push(child.childNodes.map((t) => t.value).join(''));
    }
    return null;
  }
  if (tag === 'sc-if') return { if: onlyBinding(attrs.value), c: convertChildren(node, ctx) };
  if (tag === 'sc-for') {
    return { for: onlyBinding(attrs.list), as: attrs.as, c: convertChildren(node, ctx) };
  }
  if (tag === 'a' && linksToUnlisted(attrs.href)) return null;
  const a = {};
  for (const [name, value] of Object.entries(attrs)) {
    if (hasBinding(value)) a[name] = toParts(value);
    else if (tag === 'a' && name === 'href') a[name] = rewriteHref(value, ctx.known);
    else a[name] = value;
  }
  // <template> keeps its children in .content.
  const source = tag === 'template' ? node.content : node;
  const c = convertChildren(source, ctx);
  const el = { el: tag };
  if (Object.keys(a).length > 0) el.a = a;
  if (c.length > 0) el.c = c;
  return el;
}

function textOf(node) {
  return (node.childNodes ?? [])
    .map((c) => (c.nodeName === '#text' ? c.value : textOf(c)))
    .join('');
}

function find(node, test) {
  if (test(node)) return node;
  for (const child of node.childNodes ?? []) {
    const hit = find(child, test);
    if (hit) return hit;
  }
  return null;
}

/** Compiles one design page's HTML into its data and logic source. */
export function compilePage(file, html, known) {
  const open = /<x-dc(?:\s[^>]*)?>/.exec(html);
  const close = html.lastIndexOf('</x-dc>');
  if (open === null || close < open.index) throw new Error(`${file}: no <x-dc> template`);
  const template = html.slice(open.index + open[0].length, close);

  const doc = parse(html);
  const script = find(
    doc,
    (n) => n.tagName === 'script' && n.attrs.some((a) => a.name === 'data-dc-script'),
  );
  if (script === null) throw new Error(`${file}: no data-dc-script`);
  const logic = textOf(script);
  if (!/class\s+Component\s+extends\s+DCLogic\b/.test(logic)) {
    throw new Error(`${file}: the logic is not "class Component extends DCLogic"`);
  }
  const rawProps = script.attrs.find((a) => a.name === 'data-props')?.value;
  const props = {};
  for (const [key, spec] of Object.entries(rawProps ? JSON.parse(rawProps) : {})) {
    if (!key.startsWith('$') && spec && typeof spec === 'object' && 'default' in spec) {
      props[key] = spec.default;
    }
  }
  const titleNode = find(doc, (n) => n.tagName === 'title');
  const title = titleNode ? textOf(titleNode).trim() : file;

  const ctx = { css: [], known };
  const nodes = convertChildren(parseFragment(template), ctx);
  const css = ctx.css.join('\n');
  return { page: { file, title, css, props, nodes }, logic };
}

const moduleName = (file) => file.toLowerCase();

function pageModule(file, page, logic) {
  return `'use client';
// Generated from design/${file}.dc.html by scripts/compile-design.mjs. Do not edit.
import { createElement } from 'react';
import { DCLogic } from '../../dc/dc-logic';
import { DcRoot } from '../../dc/dc-root';

${logic.trim()}

const page = JSON.parse(${JSON.stringify(JSON.stringify(page))});

export default function Page(props) {
  return createElement(DcRoot, { page, Logic: Component, slots: props?.slots });
}
`;
}

const PAGE_TYPES = `// Generated by scripts/compile-design.mjs. Do not edit.
import type { ReactElement } from 'react';
import type { Slots } from '../../dc/dc-root';

declare function Page(props?: { slots?: Slots }): ReactElement;
export default Page;
`;

function main() {
  const files = readdirSync(designDir)
    .filter((f) => f.endsWith('.dc.html'))
    .map((f) => f.slice(0, -'.dc.html'.length))
    .filter((f) => !UNLISTED.has(f))
    .sort();
  const known = new Set(files);
  const pagesDir = path.join(outDir, 'pages');
  mkdirSync(pagesDir, { recursive: true });
  const routes = [];
  for (const file of files) {
    const html = readFileSync(path.join(designDir, `${file}.dc.html`), 'utf8');
    const { page, logic } = compilePage(file, html, known);
    const name = moduleName(file);
    writeFileSync(path.join(outDir, 'pages', `${name}.js`), pageModule(file, page, logic));
    writeFileSync(path.join(outDir, 'pages', `${name}.d.ts`), PAGE_TYPES);
    routes.push({ file, name, path: pathFor(file), title: page.title });
  }

  const imports = routes.map((r, i) => `import P${i} from './pages/${r.name}.js';`).join('\n');
  const entry = (r, i) =>
    `{ path: ${JSON.stringify(r.path)}, title: ${JSON.stringify(r.title)}, Page: P${i} }`;
  const pages = routes.map((r, i) => (r.path === null ? null : entry(r, i))).filter(Boolean);
  const notFoundIndex = routes.findIndex((r) => r.file === NOT_FOUND);
  if (notFoundIndex < 0) throw new Error(`design/${NOT_FOUND}.dc.html is missing`);
  const notFound = routes[notFoundIndex];
  writeFileSync(
    path.join(outDir, 'routes.js'),
    `// Generated by scripts/compile-design.mjs. Do not edit.
${imports}

export const routes = [
  ${pages.join(',\n  ')},
];

export const notFoundPage = { title: ${JSON.stringify(notFound.title)}, Page: P${notFoundIndex} };

export const designPages = {
  ${routes.map((r, i) => `${JSON.stringify(r.file)}: P${i}`).join(',\n  ')},
};
`,
  );
  writeFileSync(
    path.join(outDir, 'routes.d.ts'),
    `// Generated by scripts/compile-design.mjs. Do not edit.
import type { ComponentType } from 'react';
import type { Slots } from '../dc/dc-root';

export interface SiteRoute {
  readonly path: string;
  readonly title: string;
  readonly Page: ComponentType;
}

export declare const routes: readonly SiteRoute[];
export declare const notFoundPage: { readonly title: string; readonly Page: ComponentType };

/** Every design page by its file name, for routes that fill its slots. */
export declare const designPages: Readonly<Record<string, ComponentType<{ slots?: Slots }>>>;
`,
  );
  // Files are overwritten in place, so a running `next dev` keeps resolving them. Modules of pages
  // that no longer exist go last, once routes.js no longer imports them.
  const wanted = new Set(files.flatMap((f) => [`${moduleName(f)}.js`, `${moduleName(f)}.d.ts`]));
  for (const f of readdirSync(pagesDir)) {
    if (!wanted.has(f)) rmSync(path.join(pagesDir, f));
  }
  process.stdout.write(`compile-design: ${files.length} pages -> src/generated\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
