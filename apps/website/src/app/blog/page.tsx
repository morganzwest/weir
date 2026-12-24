import type { Metadata } from 'next';
import { BlogListView } from '../../docs/blog';
import { pageMetadata } from '../../seo';
import { findRoute } from '../../site-routes';

const route = findRoute(['blog']);

export const metadata: Metadata = route ? pageMetadata('/blog', route.title) : {};

/** The blog's list (D-344): design/Blog with every post from content/blog in its slot. */
export default function Blog() {
  if (route === undefined) throw new Error('design/Blog.dc.html is missing');
  return <BlogListView />;
}
