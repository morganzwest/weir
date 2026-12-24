import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { HeroDemo } from '../home/hero-demo';
import { PAGE_TITLES, pageMetadata } from '../seo';
import { designPages, findRoute } from '../site-routes';

const home = findRoute([]);

export const metadata: Metadata = pageMetadata('/', PAGE_TITLES['/'] ?? home?.title ?? 'Weir');

/** The home page: design/Main, with the hero's live console demo in its slot (D-335). */
export default function HomePage() {
  const Page = designPages.Main;
  if (Page === undefined) notFound();
  return <Page slots={{ 'hero-demo': <HeroDemo /> }} />;
}
