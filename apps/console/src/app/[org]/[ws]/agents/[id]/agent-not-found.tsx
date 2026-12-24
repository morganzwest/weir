// "Agent not found" (prototype agents-pages §2): unknown, malformed, deleted and other workspaces'
// agent IDs look the same.

import { Button } from '@weir/ui';
import { Bot } from 'lucide-react';
import Link from 'next/link';

export function AgentNotFound({ base }: { base: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center">
      <Bot aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
      <h1 className="font-semibold text-[15px] tracking-[-0.02em]">Agent not found</h1>
      <p className="max-w-[380px] text-[13.5px] text-muted-foreground">It may have been deleted.</p>
      <div className="mt-2">
        <Button asChild>
          <Link href={`${base}/agents`}>Back to agents</Link>
        </Button>
      </div>
    </div>
  );
}
