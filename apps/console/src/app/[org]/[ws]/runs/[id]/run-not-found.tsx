// "Run not found" (prototype main-pages.md §6, D-105): unknown, malformed and other workspaces'
// run IDs look the same, so nothing reveals whether a run exists elsewhere. Same layout as the
// shell's "Page not found", with the page's own h1.

import { Button } from '@weir/ui';
import { Play } from 'lucide-react';
import Link from 'next/link';

export function RunNotFound({ base }: { base: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center">
      <Play aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
      <h1 className="font-semibold text-[15px] tracking-[-0.02em]">Run not found</h1>
      <p className="max-w-[380px] text-[13.5px] text-muted-foreground">
        It may belong to another workspace or have aged out of the retention window.
      </p>
      <div className="mt-2">
        <Button asChild>
          <Link href={`${base}/runs`}>Back to runs</Link>
        </Button>
      </div>
    </div>
  );
}
