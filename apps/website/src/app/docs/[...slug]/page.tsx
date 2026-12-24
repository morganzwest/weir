import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { loadDoc } from '../../../docs/content';
import { markdownPath } from '../../../docs/markdown';
import { DOCS, findDoc } from '../../../docs/nav';
import { DocsView } from '../../../docs/views';
import { pageMetadata } from '../../../seo';

export const dynamicParams = false;

export function generateStaticParams() {
  return DOCS.filter((d) => d.slug !== '').map((d) => ({ slug: d.slug.split('/') }));
}

interface Props {
  params: Promise<{ slug: string[] }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const slug = (await params).slug.join('/');
  const doc = findDoc(slug);
  if (doc === undefined) return {};
  const { meta } = await loadDoc(slug);
  return pageMetadata(
    doc.href,
    `${doc.title} · Weir docs`,
    meta.description,
    markdownPath(doc.href),
  );
}

export default async function DocPage({ params }: Props) {
  const slug = (await params).slug.join('/');
  if (findDoc(slug) === undefined || slug === '') notFound();
  return <DocsView slug={slug} />;
}
