import type { LucideIcon } from 'lucide-react';
import type * as React from 'react';
import { cn } from '../lib/utils';

type EmptyStateProps = Omit<React.ComponentProps<'div'>, 'title'> & {
  icon: LucideIcon;
  /** One line, sentence case. */
  title: string;
  /** One sentence of help. */
  description: React.ReactNode;
  /** Usually one primary button. */
  action?: React.ReactNode;
  /** Heading level for the title; pick the one that fits the page outline. */
  headingLevel?: 2 | 3 | 4;
};

/** Prototype `.empty`: dashed box, muted 28 px icon, title, one paragraph (max 380 px), action. */
function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  headingLevel = 3,
  className,
  ...props
}: EmptyStateProps) {
  const Heading = `h${headingLevel}` as const;
  return (
    <div
      data-slot="empty-state"
      className={cn(
        'flex flex-col items-center justify-center gap-2 rounded-[10px] border border-dashed px-5 py-12 text-center',
        className,
      )}
      {...props}
    >
      <Icon aria-hidden="true" className="mb-1 size-7 text-muted-foreground" />
      <Heading className="font-semibold text-[15px] tracking-[-0.02em]">{title}</Heading>
      <p className="max-w-[380px] text-[13.5px] text-muted-foreground">{description}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export { EmptyState, type EmptyStateProps };
