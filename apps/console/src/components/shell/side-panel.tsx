'use client';

// The side panel beside the rail (D-354): the workspace switcher (FR-03), the pages of the section
// in view with their live counts, Pinned and Recent, and a footer with the live status (FR-123)
// and "Hide panel". 224 px on desktop; at 900 px and below the same section list opens in a bottom
// sheet from the tab bar (mobile-nav.tsx).

import { cn } from '@weir/ui';
import { CircleX, PanelLeftClose } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { activeNavKey, type NavItem, type NavSection, workspaceBase } from '../../lib/console-nav';
import type { AttentionCounts } from './attention-counts';
import { Kbd } from './kbd';
import { LiveIndicator } from './live-indicator';
import { PanelRecords } from './panel-records';
import type { ShellData } from './shell-data';
import { SidebarCount } from './sidebar-count';
import { WorkspaceSwitcher } from './workspace-switcher';

const numbers = new Intl.NumberFormat('en-GB');

/** "2 failed" after Runs: icon plus word, never colour alone. */
function FailedMarker({ count }: { count: number | undefined }) {
  if (!count) return null;
  return (
    <span
      data-failed-runs
      title="Production runs that failed in the last 24 hours"
      className="inline-flex h-[18px] flex-none items-center gap-1 rounded-[6px] bg-danger-bg px-1.5 font-semibold text-[11px] text-danger"
    >
      <CircleX aria-hidden="true" className="size-3" />
      {numbers.format(count)} failed
    </span>
  );
}

/** Counts after a page's label: Ember for queues a person must act on, soft for active runs. */
function pageBadges(key: NavItem['key'], counts: AttentionCounts): ReactNode {
  if (key === 'approvals') {
    return (
      <SidebarCount data-approvals-badge count={counts.approvals} srLabel="pending" tone="solid" />
    );
  }
  if (key === 'handoffs' && counts.handoffs !== undefined) {
    return <SidebarCount data-handoffs-badge count={counts.handoffs} srLabel="open" tone="solid" />;
  }
  if (key === 'runs' && counts.activeRuns !== undefined) {
    return (
      <>
        <FailedMarker count={counts.failedRuns} />
        <SidebarCount data-runs-badge count={counts.activeRuns} srLabel="active" tone="soft" />
      </>
    );
  }
  return null;
}

function PageLink({
  item,
  href,
  current,
  badges,
}: {
  item: NavItem;
  href: string;
  current: boolean;
  badges: ReactNode;
}) {
  const Icon = item.icon;
  return (
    <Link
      href={href}
      aria-current={current ? 'page' : undefined}
      className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 font-medium text-[13.5px] text-sidebar-foreground outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-sidebar max-[900px]:h-11 aria-[current=page]:bg-nav-current aria-[current=page]:font-semibold aria-[current=page]:text-nav-current-foreground aria-[current=page]:shadow-[inset_2px_0_0_var(--nav-current-bar)] aria-[current=page]:hover:bg-nav-current"
    >
      <Icon
        aria-hidden="true"
        className={cn(
          'size-4 flex-none',
          current ? 'text-nav-current-icon' : 'text-muted-foreground',
        )}
      />
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {badges}
    </Link>
  );
}

/** A section's groups of pages: the panel body, and the mobile section sheet. */
export function SectionPages({
  section,
  data,
  counts,
}: {
  section: NavSection;
  data: ShellData;
  counts: AttentionCounts;
}) {
  const pathname = usePathname();
  const active = activeNavKey(pathname);
  const base = workspaceBase(data.org.slug, data.workspace.id);
  return (
    <>
      {section.groups.map((group, index) => (
        <div key={group.label} className={cn(index > 0 && 'mt-3')}>
          <h2
            id={`panel-group-${section.key}-${index}`}
            className="flex h-6 items-center px-2.5 font-semibold text-[11.5px] text-muted-foreground"
          >
            {group.label}
          </h2>
          <ul
            aria-labelledby={`panel-group-${section.key}-${index}`}
            className="flex flex-col gap-0.5"
          >
            {group.items.map((item) => (
              <li key={item.key}>
                <PageLink
                  item={item}
                  href={`${base}/${item.key}`}
                  current={active === item.key}
                  badges={pageBadges(item.key, counts)}
                />
              </li>
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}

export function SidePanel({
  id,
  section,
  data,
  counts,
  onHide,
}: {
  id: string;
  section: NavSection;
  data: ShellData;
  counts: AttentionCounts;
  onHide: () => void;
}) {
  const base = workspaceBase(data.org.slug, data.workspace.id);
  return (
    <div id={id} className="flex h-full min-h-0 w-[224px] flex-col bg-sidebar">
      <div className="flex h-[52px] flex-none items-center border-b px-2">
        <WorkspaceSwitcher data={data} collapsed={false} />
      </div>
      <nav
        aria-label={`${section.label} pages`}
        className="min-h-0 flex-1 overflow-y-auto px-3 pt-2.5 pb-3"
      >
        <SectionPages section={section} data={data} counts={counts} />
        <PanelRecords workspaceId={data.workspace.id} base={base} />
      </nav>
      <div className="flex flex-none items-center gap-2 border-t px-3 py-2">
        <LiveIndicator />
        <button
          type="button"
          onClick={onHide}
          aria-keyshortcuts="["
          aria-label="Hide panel"
          title="Hide panel ([)"
          className="ml-auto inline-flex h-8 flex-none items-center gap-2 whitespace-nowrap rounded-md px-2 font-medium text-[12.5px] text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PanelLeftClose aria-hidden="true" className="size-4" />
          Hide
          <Kbd aria-hidden="true">[</Kbd>
        </button>
      </div>
    </div>
  );
}
