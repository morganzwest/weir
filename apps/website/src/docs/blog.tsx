// The blog (D-344): the list at /blog (design/Blog with its "posts" slot filled) and each post at
// /blog/<slug> (the design/Blog-Post template with its "post-hero" and "post-body" slots filled
// from content/blog). Each post page also carries BlogPosting, FAQPage and BreadcrumbList data.

import Link from 'next/link';
import type { ComponentType, ReactNode } from 'react';
import { OG_IMAGE, SITE_NAME, SITE_URL } from '../seo';
import { designPages } from '../site-routes';
import { CopyButton, PageActions } from './client';
import { authorUrl, FAQ_HEADING, type LoadedPost, loadPost, loadPosts } from './content';
import { Icon } from './icons';
import { markdownPath } from './markdown';
import { MDX_COMPONENTS } from './mdx';
import { longDate, slugify } from './text';

export const postPath = (slug: string): string => `/blog/${slug}`;

function design(file: string): ComponentType<{ slots?: Record<string, ReactNode> }> {
  const Page = designPages[file];
  if (Page === undefined) throw new Error(`design/${file}.dc.html is missing`);
  return Page;
}

/** Initials for the author's avatar: "Morgan West" -> "MW". */
export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('')
    .slice(0, 2);
}

/** schema.org data for one post: the article, its questions and its breadcrumb. */
export function postJsonLd(post: LoadedPost, site: string = SITE_URL): object[] {
  const url = `${site}${postPath(post.slug)}`;
  const { meta } = post;
  const authorSite = authorUrl(meta.author);
  const graph: object[] = [
    {
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: meta.title,
      description: meta.description,
      url,
      mainEntityOfPage: url,
      datePublished: meta.date,
      dateModified: meta.updated,
      inLanguage: 'en-GB',
      articleSection: meta.category,
      image: `${site}${OG_IMAGE.url}`,
      author: {
        '@type': 'Person',
        name: meta.author,
        ...(authorSite ? { url: authorSite } : {}),
      },
      publisher: {
        '@type': 'Organization',
        name: SITE_NAME,
        url: site,
        logo: { '@type': 'ImageObject', url: `${site}/brand/weir-app-icon.png` },
      },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Blog', item: `${site}/blog` },
        { '@type': 'ListItem', position: 2, name: meta.title, item: url },
      ],
    },
  ];
  if (meta.faq.length > 0) {
    graph.push({
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: meta.faq.map((f) => ({
        '@type': 'Question',
        name: f.q,
        acceptedAnswer: { '@type': 'Answer', text: f.a },
      })),
    });
  }
  return graph;
}

/** JSON for a <script> element: `<` is escaped so the text can never close the element. */
const scriptJson = (value: unknown): string => JSON.stringify(value).replace(/</g, '\\u003c');

/** The author's name, linked to their own site when they have one. */
function AuthorName({ name, className }: { readonly name: string; className?: string }) {
  const url = authorUrl(name);
  if (url === undefined) return <span className={className}>{name}</span>;
  return (
    <a href={url} className={className ? `wb-author-link ${className}` : 'wb-author-link'}>
      {name}
    </a>
  );
}

function Byline({ post }: { readonly post: LoadedPost }) {
  const { meta } = post;
  return (
    <span className="wb-byline">
      <span className="wb-avatar" aria-hidden="true">
        {initials(meta.author)}
      </span>
      <AuthorName name={meta.author} className="wb-author" />
      <span>
        <time dateTime={meta.date}>{longDate(meta.date)}</time>
        {meta.updated !== meta.date ? (
          <>
            {' · Updated '}
            <time dateTime={meta.updated}>{longDate(meta.updated)}</time>
          </>
        ) : null}
        {` · ${post.minutes} min read`}
      </span>
    </span>
  );
}

function Faq({ post }: { readonly post: LoadedPost }) {
  if (post.meta.faq.length === 0) return null;
  const id = slugify(FAQ_HEADING);
  return (
    <section className="wb-faq" aria-labelledby={id}>
      <h2 id={id} className="wd-h2">
        {FAQ_HEADING}
      </h2>
      {post.meta.faq.map((f) => (
        <div key={f.q} className="wb-faq-item">
          <h3 id={slugify(f.q)} className="wd-h3">
            {f.q}
          </h3>
          <p className="wd-p">{f.a}</p>
        </div>
      ))}
    </section>
  );
}

function PostCard({ post, compact = false }: { readonly post: LoadedPost; compact?: boolean }) {
  const { meta } = post;
  return (
    <Link href={postPath(post.slug)} className="wb-card card" data-compact={compact || undefined}>
      <span className="wb-pill">{meta.category}</span>
      <span className="wb-card-title">{meta.title}</span>
      {compact ? null : <span className="wb-card-sum">{meta.summary}</span>}
      <span className="wb-card-meta">
        <time dateTime={meta.date}>{longDate(meta.date)}</time> · {post.minutes} min read
      </span>
    </Link>
  );
}

export async function BlogPostView({ slug }: { readonly slug: string }) {
  const post = await loadPost(slug);
  const { meta, Content } = post;
  const others = (await loadPosts()).filter((p) => p.slug !== slug).slice(0, 3);
  const url = `${SITE_URL}${postPath(slug)}`;
  const Page = design('Blog-Post');

  const hero = (
    <div className="wb-hero-in">
      <nav aria-label="Breadcrumb" className="wd-guide-crumbs">
        <Link href="/blog" className="fl">
          Blog
        </Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{meta.category}</span>
      </nav>
      <h1 className="wd-guide-h1 wb-h1">{meta.title}</h1>
      <Byline post={post} />
      <PageActions markdownPath={markdownPath(postPath(slug))} align="start" />
    </div>
  );

  const body = (
    <article className="wd-article wb-article">
      <script
        type="application/ld+json"
        // biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD built from our own content
        dangerouslySetInnerHTML={{ __html: scriptJson(postJsonLd(post)) }}
      />
      <Content components={MDX_COMPONENTS} />
      <Faq post={post} />
      <div className="wb-foot">
        <span className="wb-foot-author">
          <span className="wb-avatar wb-avatar-lg" aria-hidden="true">
            {initials(meta.author)}
          </span>
          <span className="wb-foot-name">
            <AuthorName name={meta.author} />
            <span className="wb-foot-role">Building Weir</span>
          </span>
        </span>
        <span className="wb-share">
          <a
            href={`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="wb-share-link obtn"
          >
            Share on LinkedIn
          </a>
          <CopyButton text={url} label="Copy link" />
        </span>
      </div>
      {others.length > 0 ? (
        <nav aria-label="More from the blog" className="wb-more">
          <h2 className="wd-h2">More from the blog</h2>
          <div className="wb-more-grid">
            {others.map((p) => (
              <PostCard key={p.slug} post={p} compact />
            ))}
          </div>
        </nav>
      ) : null}
      <p className="wb-feed">
        <Icon name="book" size={15} color="#545A68" />
        <span>
          Follow new posts with the <a href="/rss.xml">RSS feed</a>.
        </span>
      </p>
    </article>
  );

  return <Page slots={{ 'post-hero': hero, 'post-body': body }} />;
}

export async function BlogListView() {
  const posts = await loadPosts();
  const Page = design('Blog');
  const list = (
    <div className="wb-list">
      {posts.map((p) => (
        <PostCard key={p.slug} post={p} />
      ))}
    </div>
  );
  return <Page slots={{ posts: list }} />;
}
