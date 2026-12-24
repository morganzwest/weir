import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { BlogPostView, postPath } from '../../../docs/blog';
import { loadPost, postSlugs } from '../../../docs/content';
import { markdownPath } from '../../../docs/markdown';
import { pageMetadata } from '../../../seo';

export const dynamicParams = false;

export function generateStaticParams() {
  return postSlugs().map((slug) => ({ slug }));
}

interface Props {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const { meta } = await loadPost(slug);
  const path = postPath(slug);
  return pageMetadata(path, `${meta.title} · Weir blog`, meta.description, markdownPath(path), {
    publishedTime: meta.date,
    modifiedTime: meta.updated,
    authors: [meta.author],
    section: meta.category,
  });
}

export default async function BlogPostPage({ params }: Props) {
  const { slug } = await params;
  if (!postSlugs().includes(slug)) notFound();
  return <BlogPostView slug={slug} />;
}
