import type { Metadata } from 'next';
import { notFoundPage } from '../site-routes';

export const metadata: Metadata = { title: notFoundPage.title, robots: { index: false } };

export default function NotFound() {
  const { Page } = notFoundPage;
  return <Page />;
}
