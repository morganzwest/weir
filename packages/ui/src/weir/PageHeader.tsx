import type * as React from 'react';
import { cn } from '../lib/utils';

type PageHeaderProps = Omit<React.ComponentProps<'div'>, 'title'> & {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Buttons on the right; they wrap under the title on narrow screens. */
  actions?: React.ReactNode;
};

/** Prototype `.page-h`: 24 px h1, muted description (max 720 px), actions aligned to the end. */
function PageHeader({ title, description, actions, className, ...props }: PageHeaderProps) {
  return (
    <div
      data-slot="page-header"
      className={cn('mb-5 flex flex-wrap items-end justify-between gap-4', className)}
      {...props}
    >
      <div className="min-w-0">
        <h1 className="font-bold font-heading text-2xl leading-[1.15] tracking-[-0.03em]">
          {title}
        </h1>
        {description != null && (
          <p className="mt-1 max-w-[720px] text-muted-foreground">{description}</p>
        )}
      </div>
      {actions != null && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export { PageHeader, type PageHeaderProps };
