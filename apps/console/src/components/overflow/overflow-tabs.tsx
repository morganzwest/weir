'use client';

// In-page tabs as links (D-338): Members and covers, providers and decision engines, plan and
// spend. Tabs that do not fit the width go into a "More" menu at the end of the strip instead of
// wrapping or scrolling; the current tab always stays in the strip. A tab's badge (a count) never
// shrinks or wraps.

import {
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@weir/ui';
import { ChevronDown } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { MEASURE_BOX_CLASS, MEASURE_CLASS, useOverflowSplit } from './use-overflow-split';

export interface OverflowTab {
  key: string;
  label: string;
  href: string;
  /** A count beside the label, such as the number of covers. */
  badge?: ReactNode;
}

const TAB_CLASS =
  '-mb-px inline-flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap border-transparent border-b-2 px-3 font-medium text-[14px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background max-[900px]:h-11';

function TabBody({ tab }: { tab: OverflowTab }) {
  return (
    <>
      {tab.label}
      {tab.badge != null ? (
        <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-secondary px-1.5 text-muted-foreground text-xs tabular-nums">
          {tab.badge}
        </span>
      ) : null}
    </>
  );
}

export function OverflowTabs({
  label,
  tabs,
  current,
  className,
}: {
  label: string;
  tabs: readonly OverflowTab[];
  current: string;
  className?: string;
}) {
  const active = tabs.findIndex((tab) => tab.key === current);
  const { container, measure, split } = useOverflowSplit(
    tabs.length,
    active < 0 ? undefined : active,
  );
  const hidden = split.overflow.map((index) => tabs[index]).filter((tab) => tab !== undefined);

  return (
    <nav aria-label={label} className={cn('relative mb-5 border-b', className)}>
      <div aria-hidden="true" inert className={MEASURE_BOX_CLASS}>
        <div ref={measure} className={MEASURE_CLASS}>
          {tabs.map((tab) => (
            <span key={tab.key} data-overflow-item className={TAB_CLASS}>
              <TabBody tab={tab} />
            </span>
          ))}
          <span data-overflow-more className={TAB_CLASS}>
            More
            <ChevronDown className="size-3.5" />
          </span>
        </div>
      </div>
      <div ref={container} className="flex w-full min-w-0 items-center">
        <ul className="flex min-w-0 items-center">
          {split.visible.map((index) => {
            const tab = tabs[index];
            if (!tab) return null;
            return (
              <li key={tab.key}>
                <Link
                  href={tab.href}
                  aria-current={tab.key === current ? 'page' : undefined}
                  className={cn(
                    TAB_CLASS,
                    'aria-[current=page]:border-foreground aria-[current=page]:font-semibold aria-[current=page]:text-foreground',
                  )}
                >
                  <TabBody tab={tab} />
                </Link>
              </li>
            );
          })}
        </ul>
        {hidden.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger className={TAB_CLASS}>
              More
              <span className="sr-only"> tabs ({hidden.length})</span>
              <ChevronDown aria-hidden="true" className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              {hidden.map((tab) => (
                <DropdownMenuItem key={tab.key} asChild>
                  <Link href={tab.href} className="flex items-center justify-between gap-3">
                    <TabBody tab={tab} />
                  </Link>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </nav>
  );
}
