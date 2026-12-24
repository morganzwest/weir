import type { Metadata } from 'next';
import { ApiView } from '../../docs/views';
import { pageMetadata } from '../../seo';

export const metadata: Metadata = pageMetadata(
  '/api-reference',
  'API reference · Weir',
  undefined,
  '/api-reference.md',
);

export default function ApiReference() {
  return <ApiView />;
}
