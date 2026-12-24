'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import { Tabs as TabsPrimitive } from 'radix-ui';
import * as React from 'react';
import { cn } from '../lib/utils';

/**
 * Two looks from the prototype: `pill` (`.tabs`, muted track with raised active tab and optional
 * count chip) and `underline` (`.utabs`, used by Settings and Ledger).
 */
type TabsVariant = 'pill' | 'underline';
const TabsVariantContext = React.createContext<TabsVariant>('pill');

function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      className={cn('flex flex-col gap-3', className)}
      {...props}
    />
  );
}

const tabsListVariants = cva('inline-flex max-w-full items-center overflow-x-auto', {
  variants: {
    variant: {
      pill: 'w-fit gap-0.5 rounded-lg bg-muted p-[3px]',
      underline: 'w-full gap-4 border-b',
    },
  },
  defaultVariants: { variant: 'pill' },
});

function TabsList({
  className,
  variant,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> & VariantProps<typeof tabsListVariants>) {
  const resolved = variant ?? 'pill';
  return (
    <TabsVariantContext.Provider value={resolved}>
      <TabsPrimitive.List
        data-slot="tabs-list"
        data-variant={resolved}
        className={cn(tabsListVariants({ variant: resolved }), className)}
        {...props}
      />
    </TabsVariantContext.Provider>
  );
}

const tabsTriggerVariants = cva(
  "inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap font-medium text-[13.5px] outline-none transition-[color,box-shadow,background-color] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        pill: 'h-[30px] rounded-md px-3 text-muted-foreground hover:text-foreground data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-[0_1px_3px_rgba(0,0,0,0.1)]',
        underline:
          // Inset ring: the list scrolls sideways (overflow-x-auto clips vertically too), so an
          // outset ring would show only as cut-off bars beside the tab.
          '-mb-px h-9 border-transparent border-b-2 px-0.5 text-muted-foreground hover:text-foreground focus-visible:ring-inset focus-visible:ring-offset-0 data-[state=active]:border-foreground data-[state=active]:text-foreground',
      },
    },
    defaultVariants: { variant: 'pill' },
  },
);

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  const variant = React.useContext(TabsVariantContext);
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(tabsTriggerVariants({ variant }), className)}
      {...props}
    />
  );
}

/** Count chip inside a pill tab (prototype `.tab .count`). */
function TabsCount({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="tabs-count"
      className={cn(
        'rounded-full bg-border px-1.5 text-[11.5px] text-foreground tabular-nums leading-[18px]',
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('flex-1 outline-none', className)}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger, tabsListVariants };
