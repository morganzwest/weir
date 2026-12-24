import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { pageMetadata } from '../../seo';
import { findRoute, routes } from '../../site-routes';

export const dynamicParams = false;

/**
 * Pages with routes of their own: the docs, API reference, guides and blog fill their design page's
 * slots (D-216, D-344); the single guide and blog post pages are templates, served at
 * /guides/<slug> and /blog/<slug>, not at /guide and /blog-post.
 */
const OWN_ROUTES = new Set([
  '/',
  '/docs',
  '/api-reference',
  '/guides',
  '/guide',
  '/blog',
  '/blog-post',
]);

export function generateStaticParams() {
  return routes
    .filter((r) => !OWN_ROUTES.has(r.path))
    .map((r) => ({ slug: r.path.slice(1).split('/') }));
}

interface Props {
  params: Promise<{ slug: string[] }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const route = findRoute((await params).slug);
  return route === undefined ? {} : pageMetadata(route.path, route.title);
}

export default async function SitePage({ params }: Props) {
  const route = findRoute((await params).slug);
  if (route === undefined || OWN_ROUTES.has(route.path)) notFound();
  const { Page } = route;
  return <Page />;
}
