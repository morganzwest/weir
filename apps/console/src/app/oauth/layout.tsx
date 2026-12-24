// The consent screen of the workspace MCP server's OAuth (D-265): outside any organisation, because
// the person chooses the organisation and workspace there. A slim header with the Weir mark, as
// on the person's own pages; the root layout applies the theme.

import { Workflow } from 'lucide-react';
import type { ReactNode } from 'react';

export default function OAuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh bg-background">
      <header className="flex h-14 items-center gap-2 border-b px-4 font-semibold text-[15px] sm:px-6">
        <Workflow className="size-5" aria-hidden="true" />
        Weir
      </header>
      <main className="mx-auto w-full max-w-[520px] px-4 py-8 sm:px-6">{children}</main>
    </div>
  );
}
