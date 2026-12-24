// "Contract not found" (prototype agents-pages §5): unknown, malformed and other workspaces'
// contract IDs look the same. Same layout as the other detail pages' not-found states.

import { Button } from '@weir/ui';
import { ScrollText } from 'lucide-react';
import Link from 'next/link';

export function ContractNotFound({ base }: { base: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center">
      <ScrollText aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
      <h1 className="font-semibold text-[15px] tracking-[-0.02em]">Contract not found</h1>
      <p className="max-w-[380px] text-[13.5px] text-muted-foreground">It may have been removed.</p>
      <div className="mt-2">
        <Button asChild>
          <Link href={`${base}/contracts`}>Back to contracts</Link>
        </Button>
      </div>
    </div>
  );
}
