import type { Metadata } from 'next';
import { DocsView } from '../../docs/views';
import { pageMetadata } from '../../seo';

export const metadata: Metadata = pageMetadata('/docs', 'Docs · Weir', undefined, '/docs.md');

export default function DocsHome() {
  return <DocsView slug="" />;
}
