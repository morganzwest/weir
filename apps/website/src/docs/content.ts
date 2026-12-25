// Loads the MDX content under apps/website/content at build time (D-216). Every docs, guide and
// API reference page is static, so this runs only while the site is built.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { evaluate } from '@mdx-js/mdx';
import type { ComponentType, ReactElement } from 'react';
import * as runtime from 'react/jsx-runtime';
import remarkGfm from 'remark-gfm';
import { type Heading, headingsOf, plainHeading, readingMinutes } from './text';

/** A compiled MDX module's component. */
type MDXContent = (props: {
  components?: Readonly<Record<string, ComponentType<never>>>;
}) => ReactElement;

export const CONTENT_DIR = path.join(process.cwd(), 'content');

interface MdastNode {
  type: string;
  meta?: string | null;
  data?: { hProperties?: Record<string, unknown> };
  children?: MdastNode[];
}

/** Keeps a fenced block's meta (```ts title="x.ts") as data-meta on its <code>. */
function remarkCodeMeta() {
  const visit = (node: MdastNode) => {
    if (node.type === 'code' && node.meta) {
      node.data = {
        ...node.data,
        hProperties: { ...node.data?.hProperties, 'data-meta': node.meta },
      };
    }
    for (const child of node.children ?? []) visit(child);
  };
  return visit;
}

export interface Compiled<Meta> {
  readonly Content: MDXContent;
  readonly meta: Meta;
}

export async function compileMdx<Meta>(source: string, file: string): Promise<Compiled<Meta>> {
  try {
    const mod = await evaluate(source, {
      ...runtime,
      remarkPlugins: [remarkGfm, remarkCodeMeta],
      development: false,
    });
    return {
      Content: mod.default as unknown as MDXContent,
      meta: (mod as { meta?: Meta }).meta ?? ({} as Meta),
    };
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`);
  }
}

export function readContent(...parts: string[]): string {
  return readFileSync(path.join(CONTENT_DIR, ...parts), 'utf8');
}

// ---------------------------------------------------------------------------------------------
// Docs

interface DocMeta {
  readonly description: string;
  readonly updated: string;
}

export interface LoadedDoc extends Compiled<DocMeta> {
  readonly headings: readonly Heading[];
  readonly minutes: number;
}

export async function loadDoc(slug: string): Promise<LoadedDoc> {
  const file = `${slug === '' ? 'index' : slug}.mdx`;
  const source = readContent('docs', file);
  const compiled = await compileMdx<DocMeta>(source, `content/docs/${file}`);
  if (!compiled.meta.description || !compiled.meta.updated) {
    throw new Error(`content/docs/${file}: meta needs description and updated`);
  }
  return { ...compiled, headings: headingsOf(source), minutes: readingMinutes(source) };
}

// ---------------------------------------------------------------------------------------------
// Guides

interface GuideMeta {
  readonly title: string;
  readonly summary: string;
  readonly category: string;
  readonly level: 'Beginner' | 'Intermediate' | 'Advanced';
  readonly minutes: number;
  /** "Step" by default; the featured guide reads in chapters. */
  readonly unit?: string;
}

export interface LoadedGuide {
  readonly slug: string;
  readonly meta: GuideMeta;
  readonly steps: readonly { title: string; Content: MDXContent }[];
}

const FENCE = /^\s*(```|~~~)/;

/** A guide is one file; each "## " heading starts a step, shown one at a time. */
export function splitSteps(source: string): {
  preamble: string;
  steps: { title: string; body: string }[];
} {
  const lines = source.split(/\r?\n/);
  const steps: { title: string; body: string[] }[] = [];
  const preamble: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    const h = inFence ? null : /^##\s+(.+?)\s*$/.exec(line);
    if (h?.[1]) steps.push({ title: plainHeading(h[1]), body: [] });
    else (steps.at(-1)?.body ?? preamble).push(line);
  }
  return {
    preamble: preamble.join('\n'),
    steps: steps.map((s) => ({ title: s.title, body: s.body.join('\n') })),
  };
}

export function guideSlugs(): string[] {
  const dir = path.join(CONTENT_DIR, 'guides');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.mdx'))
    .map((f) => f.slice(0, -4))
    .sort();
}

export async function loadGuide(slug: string): Promise<LoadedGuide> {
  const file = `content/guides/${slug}.mdx`;
  const { preamble, steps } = splitSteps(readContent('guides', `${slug}.mdx`));
  const { meta } = await compileMdx<GuideMeta>(preamble, file);
  if (!meta.title || !meta.summary || !meta.category || !meta.level || !meta.minutes) {
    throw new Error(`${file}: meta needs title, summary, category, level and minutes`);
  }
  if (steps.length === 0) throw new Error(`${file}: no "## " steps`);
  // Imports and exports in the preamble stay available to every step.
  const shared = preamble
    .split(/\r?\n/)
    .filter((l) => /^(import|export)\s/.test(l) && !/^export const meta/.test(l))
    .join('\n');
  const compiled = await Promise.all(
    steps.map(async (s) => ({
      title: s.title,
      Content: (await compileMdx(`${shared}\n\n${s.body}`, `${file} (${s.title})`)).Content,
    })),
  );
  return { slug, meta, steps: compiled };
}

// ---------------------------------------------------------------------------------------------
// Blog (D-344)

/** The heading of a post's questions section, on the page and in its Markdown twin. */
export const FAQ_HEADING = 'Common questions';

/** Authors' own sites. A byline links to its author's site when there is one here. */
const AUTHOR_URLS: Readonly<Record<string, string>> = {
  'Morgan West': 'https://morganwest.me',
};

export function authorUrl(name: string): string | undefined {
  return AUTHOR_URLS[name];
}

export interface PostFaq {
  readonly q: string;
  readonly a: string;
}

export interface PostMeta {
  readonly title: string;
  /** The search description: one or two sentences, at most 160 characters. */
  readonly description: string;
  /** The longer teaser on the blog's list. */
  readonly summary: string;
  readonly category: string;
  /** First published, YYYY-MM-DD. */
  readonly date: string;
  /** Last changed, YYYY-MM-DD. */
  readonly updated: string;
  readonly author: string;
  /** Questions and short answers, shown at the end of the post and as FAQPage data. */
  readonly faq: readonly PostFaq[];
}

export interface LoadedPost extends Compiled<PostMeta> {
  readonly slug: string;
  readonly headings: readonly Heading[];
  readonly minutes: number;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Problems with a post's meta, as messages; empty when it is complete. */
export function postMetaProblems(meta: Partial<PostMeta>): string[] {
  const problems: string[] = [];
  for (const key of ['title', 'description', 'summary', 'category', 'author'] as const) {
    if (!meta[key]) problems.push(`meta needs ${key}`);
  }
  if ((meta.description?.length ?? 0) > 160) problems.push('description is over 160 characters');
  if (!meta.date || !ISO_DAY.test(meta.date)) problems.push('date must be YYYY-MM-DD');
  if (!meta.updated || !ISO_DAY.test(meta.updated)) problems.push('updated must be YYYY-MM-DD');
  if (meta.date && meta.updated && meta.updated < meta.date) {
    problems.push('updated is before date');
  }
  if (!Array.isArray(meta.faq) || meta.faq.some((f) => !f.q || !f.a)) {
    problems.push('faq must be a list of { q, a }');
  }
  return problems;
}

/** Every post's slug, in file name order. For newest first, use loadPosts. */
export function postSlugs(): string[] {
  const dir = path.join(CONTENT_DIR, 'blog');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.mdx'))
    .map((f) => f.slice(0, -4))
    .sort();
}

export async function loadPost(slug: string): Promise<LoadedPost> {
  const file = `content/blog/${slug}.mdx`;
  const source = readContent('blog', `${slug}.mdx`);
  const compiled = await compileMdx<PostMeta>(source, file);
  const problems = postMetaProblems(compiled.meta);
  if (problems.length > 0) throw new Error(`${file}: ${problems.join('; ')}`);
  return { ...compiled, slug, headings: headingsOf(source), minutes: readingMinutes(source) };
}

/** Every post, newest first (by first published date, then title). */
export async function loadPosts(): Promise<LoadedPost[]> {
  const posts = await Promise.all(postSlugs().map(loadPost));
  return posts.sort(
    (a, b) => b.meta.date.localeCompare(a.meta.date) || a.meta.title.localeCompare(b.meta.title),
  );
}
