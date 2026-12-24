import type { MetadataRoute } from 'next';
import { postPath } from '../docs/blog';
import { guideSlugs, loadPosts } from '../docs/content';
import { DOCS } from '../docs/nav';
import { SITE_URL } from '../seo';
import { routes } from '../site-routes';

/**
 * Design pages that are templates, not pages of their own (/guide is served at /guides/<slug>,
 * /blog-post at /blog/<slug>).
 */
const NOT_PAGES = new Set(['/guide', '/blog-post']);

// Every page the site serves (D-334): the design pages, each docs page, each guide and each blog
// post (D-344). Posts carry the date they last changed.
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const posts = await loadPosts();
  const updated = new Map(posts.map((p) => [postPath(p.slug), p.meta.updated]));
  const paths = new Set<string>([
    ...routes.map((r) => r.path).filter((p) => !NOT_PAGES.has(p)),
    ...DOCS.map((d) => d.href),
    ...guideSlugs().map((slug) => `/guides/${slug}`),
    ...updated.keys(),
  ]);
  return [...paths].sort().map((p) => {
    const lastModified = updated.get(p);
    return {
      url: `${SITE_URL}${p === '/' ? '' : p}`,
      ...(lastModified ? { lastModified } : {}),
      changeFrequency: p === '/' || p === '/blog' ? 'weekly' : 'monthly',
      priority: p === '/' ? 1 : 0.7,
    };
  });
}
