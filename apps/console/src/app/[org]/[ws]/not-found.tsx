'use client';

// Not found inside the app shell (prototype shell §2.4): an unknown page in a workspace the user
// may see. "Go to overview" opens this workspace's overview.

import { Button } from '@weir/ui';
import { CircleHelp } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { parseConsolePath, workspaceBase } from '../../../lib/console-nav';

export default function WorkspaceNotFound() {
  const path = parseConsolePath(usePathname());
  const overview = path ? `${workspaceBase(path.org, path.ws)}/overview` : '/';
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center">
      <title>Not found · Weir</title>
      <CircleHelp aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
      <h1 className="font-semibold text-[15px] tracking-[-0.02em]">Page not found</h1>
      <p className="max-w-[380px] text-[13.5px] text-muted-foreground">
        That address does not exist in Weir.
      </p>
      <div className="mt-2">
        <Button asChild>
          <Link href={overview}>Go to overview</Link>
        </Button>
      </div>
    </div>
  );
}
