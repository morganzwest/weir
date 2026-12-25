// Fails when the built site links to a page or an anchor that does not exist (D-216).
//
// Run after `next build`: it reads every prerendered page in .next/server/app, collects each
// page's element ids and its links, and checks every internal link (/path and /path#anchor and
// #anchor) against them. Links to the app (NEXT_PUBLIC_APP_URL) and to other sites are not
// followed; a bare "#" or an empty href counts as dead.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const builtDir = path.join(appDir, '.next', 'server', 'app');
const publicDir = path.join(appDir, 'public');

/** Redirects the site serves (next.config.ts): they are not pages but they are not dead. */
const REDIRECTS = new Set(['/sign-in', '/sign-up', '/about', '/install.sh', '/blog-post']);

/**
 * A page's Markdown twin (/docs/x.md) is served from /markdown/docs/x by a rewrite in
 * next.config.ts (D-336); the built route handler is what must exist.
 */
export function rewriteOf(target) {
  const m =
    /^\/(docs|guides\/[a-z0-9-]+|blog\/[a-z0-9-]+|docs\/[a-z0-9-]+|api-reference)\.md$/.exec(
      target,
    );
  return m ? `/markdown/${m[1]}` : target;
}

function walk(dir, ext, out = []) {
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p, ext, out);
    else if (f.endsWith(ext)) out.push(p);
  }
  return out;
}

const urlOf = (file, root) => `/${path.relative(root, file).split(path.sep).join('/')}`;

/** /docs/quickstart for .next/server/app/docs/quickstart.html; / for index.html. */
export function routeOf(file, root) {
  const rel = path
    .relative(root, file)
    .split(path.sep)
    .join('/')
    .replace(/\.html$/, '');
  if (rel === 'index') return '/';
  return `/${rel}`;
}

/** Every id and every <a href> of a page's HTML. */
export function scan(html) {
  const ids = new Set();
  const links = [];
  const visit = (node) => {
    for (const a of node.attrs ?? []) {
      if (a.name === 'id') ids.add(a.value);
      if (a.name === 'href' && node.tagName === 'a') links.push(a.value);
    }
    for (const c of node.childNodes ?? []) visit(c);
    if (node.content) visit(node.content);
  };
  visit(parse(html));
  return { ids, links };
}

/**
 * The dead links of a site given as { route: { ids, links } }; `files` holds the paths of the files
 * it serves (public/ and route handlers such as /rss.xml).
 */
export function deadLinks(pages, files = new Set()) {
  const dead = [];
  for (const [route, { links }] of Object.entries(pages)) {
    for (const href of links) {
      if (/^(https?:|mailto:|tel:)/.test(href)) continue;
      if (href === '' || href === '#') {
        dead.push({ route, href, why: 'links nowhere' });
        continue;
      }
      const [beforeHash = '', hash] = href.split('#');
      const rawPath = beforeHash.split('?')[0] ?? '';
      const target = rewriteOf(rawPath === '' ? route : rawPath.replace(/\/+$/, '') || '/');
      if (REDIRECTS.has(target) || files.has(target)) continue;
      const page = pages[target];
      if (page === undefined) {
        dead.push({ route, href, why: 'no such page' });
        continue;
      }
      if (hash && !page.ids.has(decodeURIComponent(hash))) {
        dead.push({ route, href, why: 'no such anchor' });
      }
    }
  }
  return dead;
}

function main() {
  if (!existsSync(builtDir)) {
    process.stderr.write('check-links: build the site first (next build)\n');
    process.exit(1);
  }
  const pages = {};
  const files = new Set([
    ...walk(publicDir, '').map((f) => urlOf(f, publicDir)),
    // Static route handlers are built as <path>.body.
    ...walk(builtDir, '.body').map((f) => urlOf(f, builtDir).replace(/\.body$/, '')),
  ]);
  for (const file of walk(builtDir, '.html')) {
    const route = routeOf(file, builtDir);
    if (route === '/_not-found' || route.startsWith('/_')) continue;
    pages[route] = scan(readFileSync(file, 'utf8'));
  }
  const dead = deadLinks(pages, files);
  const count = Object.values(pages).reduce((n, p) => n + p.links.length, 0);
  if (dead.length > 0) {
    for (const d of dead) process.stderr.write(`${d.route}: ${d.href} (${d.why})\n`);
    process.stderr.write(`check-links: ${dead.length} dead links\n`);
    process.exit(1);
  }
  process.stdout.write(
    `check-links: ${Object.keys(pages).length} pages, ${count} links, none dead\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
