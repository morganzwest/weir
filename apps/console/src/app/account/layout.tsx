// The person's own pages (T7.2, D-160): outside any organisation, because a person's sign-in
// details and second factors apply in every organisation they belong to. A slim header with the
// Weir mark and the way back; the root layout applies the theme.

import { Workflow } from 'lucide-react';
import type { ReactNode } from 'react';

export default function AccountLayout({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh bg-background">
      <header className="flex h-14 items-center gap-2 border-b px-4 font-semibold text-[15px] sm:px-6">
        <Workflow className="size-5" aria-hidden="true" />
        Weir
      </header>
      <main className="mx-auto w-full max-w-[760px] px-4 py-8 sm:px-6">{children}</main>
    </div>
  );
}
