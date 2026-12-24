// Full-page empty state for pages without the app shell (not found, no organisation). Same look as
// the EmptyState component, with the title as the page's h1.

import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function CentredState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  action: ReactNode;
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center p-4 sm:p-6">
      <div className="flex w-full max-w-[560px] flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center">
        <Icon aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
        <h1 className="font-semibold text-[15px] tracking-[-0.02em]">{title}</h1>
        <p className="max-w-[380px] text-[13.5px] text-muted-foreground">{description}</p>
        <div className="mt-2">{action}</div>
      </div>
    </main>
  );
}
