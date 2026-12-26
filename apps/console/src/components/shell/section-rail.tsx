'use client';

// The section rail (D-354): 64 px of Carbon in both themes, the brand's spine. The logo goes to the
// Overview; Operate, Build, Govern and Platform each show their pages in the side panel (choosing
// the section already shown hides the panel); the bell, Help and docs and the account sit at the
// foot. Operate carries an Ember count of everything waiting for a person (approvals and
// hand-offs), so the signal stays when the panel is hidden. Desktop only: at 900 px and below the
// tab bar takes its place.

import { cn, Tooltip, TooltipContent, TooltipTrigger, WeirLogo } from '@weir/ui';
import Link from 'next/link';
import { NAV_SECTIONS, type NavSectionKey } from '../../lib/console-nav';
import { AccountMenu } from './account-menu';
import { type AttentionCounts, needsYouTotal } from './attention-counts';
import { HelpMenu } from './help-menu';
import { useLandmarkContainer } from './landmark-container';
import { NotificationsButton } from './notifications-button';
import type { ShellData } from './shell-data';

const numbers = new Intl.NumberFormat('en-GB');

/** The Ember count on a rail icon: `9+` above nine, ringed in the rail colour. */
export function RailCount({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      aria-hidden="true"
      data-rail-count
      className="absolute -top-1.5 -right-1.5 grid h-[18px] min-w-[18px] place-items-center rounded-full border-2 border-rail bg-ember px-1 font-bold text-[10.5px] text-ember-foreground leading-none tabular-nums"
    >
      {count > 9 ? '9+' : count}
    </span>
  );
}

export function SectionRail({
  data,
  counts,
  highlighted,
  panelId,
  panelOpen,
  onSection,
  onShortcuts,
  onSignOut,
}: {
  data: ShellData;
  counts: AttentionCounts;
  /** The section drawn as current: the one in the panel, or the current page's when it is hidden. */
  highlighted: NavSectionKey;
  panelId: string;
  panelOpen: boolean;
  onSection: (key: NavSectionKey) => void;
  onShortcuts: (from: HTMLElement | null) => void;
  onSignOut: (from: HTMLElement | null) => void;
}) {
  const base = `/${encodeURIComponent(data.org.slug)}/${encodeURIComponent(data.workspace.id)}`;
  const waiting = needsYouTotal(counts);
  const landmark = useLandmarkContainer();
  return (
    <div
      ref={landmark.ref}
      className="flex h-full w-16 flex-col items-center border-rail-border border-r bg-rail text-rail-foreground"
    >
      <div className="grid h-[52px] flex-none place-items-center">
        <Tooltip>
          <TooltipTrigger asChild>
            <Link
              href={`${base}/overview`}
              aria-label="Weir, go to Overview"
              className="grid size-10 place-items-center rounded-[10px] outline-none hover:bg-rail-hover focus-visible:ring-2 focus-visible:ring-rail-ring"
            >
              <span aria-hidden="true">
                <WeirLogo variant="symbol" size={26} tone="dark" />
              </span>
            </Link>
          </TooltipTrigger>
          <TooltipContent side="right" container={landmark.container}>
            Overview
          </TooltipContent>
        </Tooltip>
      </div>
      <nav aria-label="Sections" className="flex flex-col items-center gap-1.5 pt-2">
        <ul className="flex flex-col items-center gap-1.5">
          {NAV_SECTIONS.map((section) => {
            const Icon = section.icon;
            const current = section.key === highlighted;
            const count = section.key === 'operate' ? waiting : 0;
            return (
              <li key={section.key}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      data-rail-section={section.key}
                      aria-controls={panelId}
                      aria-expanded={panelOpen && current}
                      aria-current={current ? 'true' : undefined}
                      onClick={() => onSection(section.key)}
                      className="group/rail flex h-14 w-14 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-rail-ring"
                    >
                      <span
                        className={cn(
                          'relative grid h-8 w-10 place-items-center rounded-[10px] transition-colors duration-150',
                          current
                            ? 'bg-rail-current text-rail-current-icon'
                            : 'text-rail-foreground group-hover/rail:bg-rail-hover',
                        )}
                      >
                        <Icon aria-hidden="true" className="size-[18px]" />
                        <RailCount count={count} />
                      </span>
                      <span
                        className={cn(
                          'text-[10.5px] leading-3',
                          current
                            ? 'font-bold text-rail-foreground'
                            : 'font-medium text-rail-muted',
                        )}
                      >
                        {section.label}
                      </span>
                      {count > 0 ? (
                        <span className="sr-only">
                          ({numbers.format(count)} waiting for a person)
                        </span>
                      ) : null}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right" container={landmark.container}>
                    {count > 0
                      ? `${section.label}, ${numbers.format(count)} need you`
                      : section.label}
                  </TooltipContent>
                </Tooltip>
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="flex-1" />
      <div className="flex flex-col items-center gap-1.5 pb-3.5">
        <NotificationsButton
          variant="rail"
          orgSlug={data.org.slug}
          workspaceId={data.workspace.id}
          initialMenu={data.notifications}
        />
        <HelpMenu setupHref={`${base}/setup`} onShortcuts={onShortcuts} />
        <AccountMenu
          variant="rail"
          user={data.user}
          profileHref={`${base}/profile`}
          onSignOut={onSignOut}
        />
      </div>
    </div>
  );
}
