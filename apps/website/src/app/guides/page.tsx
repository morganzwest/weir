import type { Metadata } from 'next';
import { pageMetadata } from '../../seo';
import { findRoute } from '../../site-routes';

const route = findRoute(['guides']);

export const metadata: Metadata = route ? pageMetadata('/guides', route.title) : {};

export default function Guides() {
  if (route === undefined) throw new Error('design/Guides.dc.html is missing');
  const { Page } = route;
  return <Page />;
}
