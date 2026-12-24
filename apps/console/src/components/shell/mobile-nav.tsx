'use client';

// The tab bar at 900 px and below (D-354): the rail's four sections and More, 64 px of Carbon at the
// foot of the screen. A section opens a bottom sheet with its pages and counts (the same list as
// the side panel); More opens the workspace switcher, Pinned and Recent, Help and docs and the
// account. Following a link closes the sheet (the shell closes it on every route change).

import {
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from '@weir/ui';
import { CircleHelp, Ellipsis } from 'lucide-react';
import { useRef } from 'react';
import { NAV_SECTIONS, type NavSectionKey, navSection, workspaceBase } from '../../lib/console-nav';
import { AccountMenu } from './account-menu';
import { type AttentionCounts, needsYouTotal } from './attention-counts';
import { HelpMenuItems } from './help-menu';
import { PanelRecords } from './panel-records';
import { RailCount } from './section-rail';
import type { ShellData } from './shell-data';
import { SectionPages } from './side-panel';
import { WorkspaceSwitcher } from './workspace-switcher';

export type MobileSheet = NavSectionKey | 'more' | null;

const numbers = new Intl.NumberFormat('en-GB');

function TabButton({
  label,
  icon: Icon,
  current,
  open,
  count = 0,
  onClick,
}: {
  label: string;
  icon: typeof Ellipsis;
  current: boolean;
  open: boolean;
  count?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-current={current ? 'true' : undefined}
      data-tab={label}
      className="flex min-h-11 min-w-0 flex-1 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-rail-ring"
    >
      <span
        className={cn(
          'relative grid h-7 w-11 place-items-center rounded-[10px]',
          current ? 'bg-rail-current text-rail-current-icon' : 'text-rail-foreground',
        )}
      >
        <Icon aria-hidden="true" className="size-[18px]" />
        <RailCount count={count} />
      </span>
      <span
        className={cn(
          'truncate text-[10.5px] leading-3',
          current ? 'font-bold text-rail-foreground' : 'font-medium text-rail-muted',
        )}
      >
        {label}
      </span>
      {count > 0 ? (
        <span className="sr-only">({numbers.format(count)} waiting for a person)</span>
      ) : null}
    </button>
  );
}

export function MobileTabBar({
  counts,
  current,
  sheet,
  onSheet,
}: {
  counts: AttentionCounts;
  /** The current page's section. */
  current: NavSectionKey;
  sheet: MobileSheet;
  onSheet: (sheet: MobileSheet) => void;
}) {
  const waiting = needsYouTotal(counts);
  return (
    <nav
      aria-label="Sections"
      className="flex h-[calc(60px+env(safe-area-inset-bottom))] flex-none items-center gap-1 border-rail-border border-t bg-rail px-2 pb-[env(safe-area-inset-bottom)] min-[901px]:hidden"
    >
      {NAV_SECTIONS.map((section) => (
        <TabButton
          key={section.key}
          label={section.label}
          icon={section.icon}
          current={section.key === current}
          open={sheet === section.key}
          count={section.key === 'operate' ? waiting : 0}
          onClick={() => onSheet(sheet === section.key ? null : section.key)}
        />
      ))}
      <TabButton
        label="More"
        icon={Ellipsis}
        current={false}
        open={sheet === 'more'}
        onClick={() => onSheet(sheet === 'more' ? null : 'more')}
      />
    </nav>
  );
}

export function MobileSheets({
  data,
  counts,
  sheet,
  onSheet,
  onShortcuts,
  onSignOut,
  onCloseAutoFocus,
}: {
  data: ShellData;
  counts: AttentionCounts;
  sheet: MobileSheet;
  onSheet: (sheet: MobileSheet) => void;
  onShortcuts: (from: HTMLElement | null) => void;
  onSignOut: (from: HTMLElement | null) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const base = workspaceBase(data.org.slug, data.workspace.id);
  const helpRef = useRef<HTMLButtonElement>(null);
  const section = sheet && sheet !== 'more' ? navSection(sheet) : null;
  return (
    <Sheet open={sheet !== null} onOpenChange={(open) => (open ? undefined : onSheet(null))}>
      <SheetContent
        side="bottom"
        className="max-h-[80dvh] gap-0 rounded-t-[14px] bg-sidebar p-0 pb-[env(safe-area-inset-bottom)]"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <SheetTitle className="px-4 pt-4 pb-2 font-heading font-semibold text-base">
          {section ? section.label : 'More'}
        </SheetTitle>
        <SheetDescription className="sr-only">
          {section
            ? `The ${section.label} pages of this workspace.`
            : 'Switch workspace, open a recent record, get help or open your account menu.'}
        </SheetDescription>
        <div className="min-h-0 overflow-y-auto px-3 pb-4">
          {section ? (
            <nav aria-label={`${section.label} pages`}>
              <SectionPages section={section} data={data} counts={counts} />
            </nav>
          ) : (
            <div className="flex flex-col gap-2">
              <WorkspaceSwitcher data={data} collapsed={false} />
              <PanelRecords workspaceId={data.workspace.id} base={base} />
              <div className="mt-2 flex flex-col gap-1 border-t pt-2">
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger
                    ref={helpRef}
                    className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 text-left font-medium text-sm outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <CircleHelp aria-hidden="true" className="size-4 text-muted-foreground" />
                    Help and docs
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="w-[240px]">
                    <HelpMenuItems
                      setupHref={`${base}/setup`}
                      onShortcuts={onShortcuts}
                      from={() => helpRef.current}
                    />
                  </DropdownMenuContent>
                </DropdownMenu>
                <AccountMenu
                  user={data.user}
                  profileHref={`${base}/profile`}
                  onSignOut={onSignOut}
                />
              </div>
            </div>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
