import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { type Theme, UiGallery } from './ui-gallery';

// Route `/_ui`: the folder is named `%5Fui` because Next.js treats `_folders` as private
// (not routable); `%5F` is the URL-encoded underscore.

export const metadata: Metadata = {
  title: 'UI kit',
  robots: { index: false, follow: false },
};

type UiPageProps = { searchParams: Promise<{ theme?: string | string[] }> };

/**
 * Dev-only visual check of every packages/ui component in light and dark (BUILD_PLAN T0.7).
 * Production builds answer 404.
 */
export default async function UiPage({ searchParams }: UiPageProps) {
  if (process.env.NODE_ENV === 'production') notFound();
  const { theme } = await searchParams;
  const initialTheme: Theme = theme === 'dark' ? 'dark' : 'light';
  return <UiGallery initialTheme={initialTheme} />;
}
