// Not found page (prototype-notes/shell-core.md §2.4, gov-pages.md §5). Also what a signed-in user
// sees for another organisation's or workspace's URL (T1.2): the response never says whether it
// exists.

import { Button } from '@weir/ui';
import { CircleHelp } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { CentredState } from './_components/centred-state';

export const metadata: Metadata = { title: 'Not found' };

export default function NotFound() {
  return (
    <>
      {/* Rendered, not only metadata: when a page or layout calls notFound(), the parent page's
          metadata would otherwise win ("Overview · Weir", or the bare "Weir"). */}
      <title>Not found · Weir</title>
      <CentredState
        icon={CircleHelp}
        title="Page not found"
        description="That address does not exist in Weir."
        action={
          <Button asChild>
            <Link href="/">Go to overview</Link>
          </Button>
        }
      />
    </>
  );
}
