// Any other path inside a workspace is the in-shell "Page not found" (prototype shell §2.4). An
// organisation or workspace the user may not see never gets here: the layout answers 404 first.

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';

// The not-found boundary's own <title> can lose to the default title streamed with the metadata.
export const metadata: Metadata = { title: 'Not found' };

export default function UnknownPage() {
  notFound();
}
