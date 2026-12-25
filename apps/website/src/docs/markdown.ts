// The docs as plain Markdown for AI tools and readers (D-336): /docs/<slug>.md, /guides/<slug>.md,
// /blog/<slug>.md (D-344), /api-reference.md, /llms.txt and /llms-full.txt. Everything is built from the same MDX sources
// as the HTML pages, so the two never drift.

import { API_EXAMPLES } from '../../content/api/examples';
import { API_BASE, type ApiOperation, apiTags, type Param } from './api';
import {
  authorUrl,
  FAQ_HEADING,
  guideSlugs,
  type PostFaq,
  postSlugs,
  readContent,
} from './content';
import { DOC_GROUPS, DOCS, docHref } from './nav';

/**
 * The website's own address. It is the console's address without its `app.` host (D-328: the
 * console is `app.<domain>` and the website `<domain>`), unless NEXT_PUBLIC_SITE_URL says
 * otherwise.
 */
export function siteUrl(env: Record<string, string | undefined> = process.env): string {
  const explicit = env.NEXT_PUBLIC_SITE_URL?.replace(/\/+$/, '');
  if (explicit) return explicit;
  const app = env.NEXT_PUBLIC_APP_URL?.replace(/\/+$/, '') ?? '';
  const m = /^https:\/\/app\.([^/]+)$/.exec(app);
  return m ? `https://${m[1]}` : 'https://weir.morganwest.me';
}

/** The Markdown twin of a page's path: /docs -> /docs.md, /guides/x -> /guides/x.md. */
export const markdownPath = (pagePath: string): string => `${pagePath.replace(/\/+$/, '')}.md`;

// ---------------------------------------------------------------------------------------------
// MDX to Markdown

const FENCE = /^\s*(```|~~~)/;
const ATTR = /(\w+)=(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g;

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(ATTR)) {
    if (m[1]) out[m[1]] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

/** A JS literal from our own content (an `items={[…]}` array or the meta object). */
function literal(expr: string): unknown {
  // Content is ours and read only while the site is built; it is never user input.
  return new Function(`return (${expr});`)();
}

/** The `export const meta = {…}` object of an MDX file. */
export function metaOf(source: string): Record<string, unknown> {
  const m = /export const meta = (\{[\s\S]*?\n\});?/.exec(source);
  return m?.[1] ? (literal(m[1]) as Record<string, unknown>) : {};
}

type ChainItem = string | { label: string; kind?: string };

function chainText(items: readonly ChainItem[]): string {
  return items
    .map((i) => (typeof i === 'string' ? i : i.kind ? `${i.label} (${i.kind})` : i.label))
    .join(' → ');
}

/** `[x](/docs/y#z)` becomes an absolute link to the Markdown twin, so an agent can follow it. */
function absoluteLinks(line: string, site: string): string {
  return line.replace(/\]\((\/[^)\s]*)\)/g, (_all, href: string) => {
    const [path = '', hash] = href.split('#');
    const isDoc = path === '/docs' || /^\/(docs|guides|blog)\/[^/]+$/.test(path);
    const target = isDoc || path === '/api-reference' ? markdownPath(path) : path;
    return `](${site}${target}${hash ? `#${hash}` : ''})`;
  });
}

/** Turns one MDX file's body into plain Markdown: components become their Markdown meaning. */
export function mdxToMarkdown(source: string, site: string = siteUrl()): string {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  let quote = 0; // depth of open <Callout>s: their lines are quoted
  let step = 0;
  const push = (line: string) => out.push(quote > 0 ? (line === '' ? '>' : `> ${line}`) : line);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (FENCE.test(line)) {
      inFence = !inFence;
      // Drop the site-only fence meta (tab=npm, title="x.ts"): plain Markdown has no use for it.
      push(line.replace(/^(\s*(?:```|~~~)\w*)\s.*$/, '$1'));
      continue;
    }
    if (inFence) {
      push(line);
      continue;
    }
    const t = line.trim();

    // The meta export and any import lines are for the site, not the reader.
    if (t.startsWith('export const meta')) {
      while (i < lines.length && !/^\};?\s*$/.test(lines[i] ?? '')) i++;
      continue;
    }
    if (/^(import|export)\s/.test(t)) continue;
    if (/^\{\/\*.*\*\/\}$/.test(t)) continue;

    // Multi-line self-closing tags (Chain, Checklist) are gathered first.
    if (/^<(Chain|Checklist)\b/.test(t)) {
      let tag = t;
      while (!tag.endsWith('/>') && i + 1 < lines.length) tag += ` ${(lines[++i] ?? '').trim()}`;
      const m = /items=\{([\s\S]*)\}\s*(?:\w+=|\/>)/.exec(tag);
      const items = m?.[1] ? (literal(m[1]) as ChainItem[]) : [];
      if (tag.startsWith('<Chain')) push(`Flow: ${chainText(items)}`);
      else for (const item of items) push(`- [ ] ${typeof item === 'string' ? item : item.label}`);
      continue;
    }

    if (/^<Callout\b/.test(t)) {
      const { title } = attrs(t);
      quote++;
      if (title) push(`**${title}**`);
      const rest = t.replace(/^<Callout\b[^>]*>/, '').replace(/<\/Callout>$/, '');
      if (rest) push(absoluteLinks(rest, site));
      if (t.endsWith('</Callout>')) quote--;
      continue;
    }
    if (t === '</Callout>') {
      // Drop a trailing empty quote line.
      if (out.at(-1) === '>') out.pop();
      quote = Math.max(0, quote - 1);
      continue;
    }

    if (t === '<Steps>') {
      step = 0;
      continue;
    }
    if (/^<Step\b/.test(t)) {
      step++;
      push(`### Step ${step}: ${attrs(t).title ?? ''}`.trimEnd());
      continue;
    }

    if (/^<Card\b/.test(t)) {
      let tag = t;
      while (!tag.includes('</Card>') && !tag.endsWith('/>') && i + 1 < lines.length) {
        tag += ` ${(lines[++i] ?? '').trim()}`;
      }
      const { href = '', title = '' } = attrs(tag.replace(/>[\s\S]*$/, '>'));
      const text = tag
        .replace(/^<Card\b[^>]*>/, '')
        .replace(/<\/Card>$/, '')
        .trim();
      push(absoluteLinks(`- [${title}](${href})${text ? `: ${text}` : ''}`, site));
      continue;
    }

    // Wrappers with no Markdown meaning of their own.
    if (/^<\/?(Steps|Step|Cards|CodeTabs)\b[^>]*>$/.test(t)) continue;

    push(absoluteLinks(line, site));
  }
  return tidy(out.join('\n'));
}

/** At most one blank line in a row, outside code; no blank lines at the ends. */
function tidy(text: string): string {
  return `${text.replace(/\n{3,}/g, '\n\n').replace(/(^\n+|\n+$)/g, '')}\n`;
}

function frontMatter(fields: Record<string, string>): string {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return `---\n${lines.join('\n')}\n---\n\n`;
}

const FOOTER = (site: string) =>
  `\n---\n\nThis page is part of the Weir docs. For an index of every page in Markdown, see ${site}/llms.txt.\n`;

// ---------------------------------------------------------------------------------------------
// Pages

export interface MarkdownPage {
  /** Path of the HTML page, such as /docs/quickstart. */
  readonly path: string;
  readonly title: string;
  readonly description: string;
  readonly section: string;
  readonly markdown: () => string;
}

function docPage(slug: string, title: string, group: string, site: string): MarkdownPage {
  const source = readContent('docs', `${slug === '' ? 'index' : slug}.mdx`);
  const meta = metaOf(source);
  const description = String(meta.description ?? '');
  const path = docHref(slug);
  return {
    path,
    title,
    description,
    section: group,
    markdown: () =>
      `${frontMatter({
        title,
        description,
        url: `${site}${path}`,
        last_updated: String(meta.updated ?? ''),
      })}# ${title}\n\n${description}\n\n${mdxToMarkdown(source, site)}${FOOTER(site)}`,
  };
}

function guidePage(slug: string, site: string): MarkdownPage {
  const source = readContent('guides', `${slug}.mdx`);
  const meta = metaOf(source);
  const title = String(meta.title ?? slug);
  const summary = String(meta.summary ?? '');
  const path = `/guides/${slug}`;
  const facts = [meta.category, meta.level, meta.minutes ? `${meta.minutes} minutes` : '']
    .filter(Boolean)
    .join(' · ');
  return {
    path,
    title,
    description: summary,
    section: 'Guides',
    markdown: () =>
      frontMatter({ title, description: summary, url: `${site}${path}` }) +
      `# ${title}\n\n${summary}\n\n${facts ? `${facts}\n\n` : ''}${mdxToMarkdown(source, site)}${FOOTER(site)}`,
  };
}

/** A blog post's questions as Markdown: one heading, then each question and its answer. */
export function faqMarkdown(faq: readonly PostFaq[]): string {
  if (faq.length === 0) return '';
  return `## ${FAQ_HEADING}\n\n${faq.map((f) => `### ${f.q}\n\n${f.a}`).join('\n\n')}\n`;
}

function postPage(slug: string, site: string): MarkdownPage {
  const source = readContent('blog', `${slug}.mdx`);
  const meta = metaOf(source);
  const title = String(meta.title ?? slug);
  const description = String(meta.description ?? '');
  const author = String(meta.author ?? '');
  const authorSite = authorUrl(author);
  const date = String(meta.date ?? '');
  const updated = String(meta.updated ?? '');
  const faq = Array.isArray(meta.faq) ? (meta.faq as PostFaq[]) : [];
  const path = `/blog/${slug}`;
  const byline = [
    authorSite ? `[${author}](${authorSite})` : author,
    date ? `published ${date}` : '',
    updated && updated !== date ? `updated ${updated}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  const body = mdxToMarkdown(source, site);
  const questions = faqMarkdown(faq);
  return {
    path,
    title,
    description,
    section: 'Blog',
    markdown: () =>
      frontMatter({
        title,
        description,
        url: `${site}${path}`,
        author,
        published: date,
        last_updated: updated,
      }) +
      `# ${title}\n\n${byline ? `By ${byline}\n\n` : ''}${body}${questions ? `\n${questions}` : ''}` +
      `\n---\n\nThis post is from the Weir blog. For an index of every page in Markdown, see ${site}/llms.txt.\n`,
  };
}

/** Every page with a Markdown twin, in reading order. The API reference is added by its route. */
export function markdownPages(site: string = siteUrl()): MarkdownPage[] {
  return [
    ...DOCS.map((d) => docPage(d.slug, d.title, d.group === 'Docs' ? 'Updates' : d.group, site)),
    ...guideSlugs().map((s) => guidePage(s, site)),
    ...postSlugs().map((s) => postPage(s, site)),
  ];
}

// ---------------------------------------------------------------------------------------------
// llms.txt (https://llmstxt.org)

export function llmsTxt(
  pages: readonly MarkdownPage[],
  apiDescription: string,
  site: string = siteUrl(),
): string {
  const entry = (p: MarkdownPage) =>
    `- [${p.title}](${site}${markdownPath(p.path)})${p.description ? `: ${oneLine(p.description)}` : ''}`;
  const sections = [...DOC_GROUPS.map((g) => g.title), 'Guides', 'Blog'];
  const body = sections
    .map((s) => {
      const items = pages.filter((p) => p.section === s);
      return items.length > 0 ? `## ${s}\n\n${items.map(entry).join('\n')}` : '';
    })
    .filter(Boolean);
  const updates = pages.filter((p) => p.section === 'Updates');
  return `# Weir

> Weir is a source-available platform you run on your own server, where AI agents trigger durable, auditable workflows through typed contracts. Agents act only through contracts you grant; flows run durably with human approvals; every step is recorded on a tamper-evident audit ledger.

Weir is free to run and has no hosted plan. It is an early preview. Install it: ${site}/install. What the licence allows: ${site}/licence. Source code: https://github.com/morganzwest/weir. Examples write your own domain as \`your-domain.example\`.

Every page below is Markdown. To get any docs page as Markdown, add \`.md\` to its URL (for example ${site}/docs/quickstart.md), or request it with the header \`Accept: text/markdown\`. All pages in one file: ${site}/llms-full.txt.

${body.join('\n\n')}

## API

- [API reference](${site}/api-reference.md): ${oneLine(apiDescription)}

## Optional

${[...updates.map(entry), `- [All docs in one file](${site}/llms-full.txt): every page above, concatenated`].join('\n')}
`;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------------------------------------
// API reference

function paramLines(params: readonly Param[], depth = 0): string[] {
  return params.flatMap((p) => [
    `${'  '.repeat(depth)}- \`${p.name}\` (${p.type}${p.required ? ', required' : ''})${p.description ? `: ${oneLine(p.description)}` : ''}`,
    ...paramLines(p.children, depth + 1),
  ]);
}

function operationMarkdown(op: ApiOperation): string {
  const ex = API_EXAMPLES[op.operationId];
  const parts = [`### ${op.summary}`, `\`${op.method} ${API_BASE}${op.path}\``];
  if (op.description) parts.push(op.description);
  if (ex?.notes) parts.push(ex.notes);
  const lists: [string, readonly Param[]][] = [
    ['Path parameters', op.pathParams],
    ['Query parameters', op.queryParams],
    ['Headers', op.headerParams],
    ['Body parameters', op.bodyParams],
  ];
  for (const [title, params] of lists) {
    if (params.length > 0) parts.push(`${title}:\n\n${paramLines(params).join('\n')}`);
  }
  parts.push(
    `Responses:\n\n${op.responses.map((r) => `- \`${r.status}\`: ${oneLine(r.description)}`).join('\n')}`,
  );
  if (ex) {
    parts.push(`Request:\n\n\`\`\`bash\n${ex.curl}\n\`\`\``);
    if (ex.typescript) parts.push(`With the TypeScript SDK:\n\n\`\`\`ts\n${ex.typescript}\n\`\`\``);
    parts.push(`Response (${ex.response.status}):\n\n\`\`\`json\n${ex.response.body}\n\`\`\``);
  }
  return parts.join('\n\n');
}

/** The API reference page as one Markdown file: the overview, then every operation by tag. */
export function apiMarkdown(site: string = siteUrl()): { description: string; markdown: string } {
  const source = readContent('api', 'overview.mdx');
  const overview = mdxToMarkdown(source, site);
  const description = oneLine(overview.split('\n\n')[0] ?? '');
  const tags = apiTags().map(
    (t) =>
      `## ${t.name}\n\n${t.description ? `${t.description}\n\n` : ''}${t.operations.map(operationMarkdown).join('\n\n')}`,
  );
  const markdown =
    frontMatter({ title: 'API reference', description, url: `${site}/api-reference` }) +
    `# API reference\n\nBase URL: ${API_BASE}/v1\n\n${overview}\n${tags.join('\n\n')}\n${FOOTER(site)}`;
  return { description, markdown };
}
