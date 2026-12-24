import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { guideSlugs, loadGuide } from '../../../docs/content';
import { markdownPath } from '../../../docs/markdown';
import { GuideView } from '../../../docs/views';
import { pageMetadata } from '../../../seo';

export const dynamicParams = false;

export function generateStaticParams() {
  return guideSlugs().map((slug) => ({ slug }));
}

interface Props {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const { meta } = await loadGuide(slug);
  return pageMetadata(
    `/guides/${slug}`,
    `${meta.title} · Weir guides`,
    meta.summary,
    markdownPath(`/guides/${slug}`),
  );
}

export default async function GuidePage({ params }: Props) {
  const { slug } = await params;
  if (!guideSlugs().includes(slug)) notFound();
  return <GuideView slug={slug} />;
}
