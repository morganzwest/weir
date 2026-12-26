'use client';

// "Help and docs" on the rail (D-354): the public docs and changelog on the website (D-336), the
// workspace's setup guide (D-210) and the keyboard shortcuts dialog. Moved out of the account menu,
// which keeps the member's own settings.

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@weir/ui';
import { BookOpen, CircleHelp, Compass, ExternalLink, Keyboard, Megaphone } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useRef } from 'react';
import { useLandmarkContainer } from './landmark-container';
import { railButtonClass } from './rail-button';

/** The marketing site and public docs (same address as the sign-in pages' "Back to weir"). */
const WEBSITE_URL = 'https://weir.morganwest.me';

export function HelpMenuItems({
  setupHref,
  onShortcuts,
  from,
}: {
  setupHref: string;
  onShortcuts: (from: HTMLElement | null) => void;
  /** The element focus returns to after the shortcuts dialog. */
  from: () => HTMLElement | null;
}) {
  return (
    <>
      <DropdownMenuItem asChild>
        <a href={`${WEBSITE_URL}/docs`} target="_blank" rel="noopener">
          <BookOpen aria-hidden="true" />
          Documentation
          <ExternalLink aria-hidden="true" className="ml-auto size-3.5 text-muted-foreground" />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      </DropdownMenuItem>
      <DropdownMenuItem asChild>
        <a href={`${WEBSITE_URL}/docs/changelog`} target="_blank" rel="noopener">
          <Megaphone aria-hidden="true" />
          What’s new
          <ExternalLink aria-hidden="true" className="ml-auto size-3.5 text-muted-foreground" />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
      </DropdownMenuItem>
      <DropdownMenuItem asChild>
        <Link href={setupHref}>
          <Compass aria-hidden="true" />
          Setup guide
        </Link>
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => onShortcuts(from())}>
        <Keyboard aria-hidden="true" />
        Keyboard shortcuts
      </DropdownMenuItem>
    </>
  );
}

export function HelpMenu({
  setupHref,
  onShortcuts,
}: {
  setupHref: string;
  onShortcuts: (from: HTMLElement | null) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const landmark = useLandmarkContainer();
  const setTrigger = useCallback(
    (element: HTMLButtonElement | null) => {
      triggerRef.current = element;
      landmark.ref(element);
    },
    [landmark.ref],
  );
  return (
    <DropdownMenu modal={false}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger
            ref={setTrigger}
            aria-label="Help and docs"
            className={railButtonClass}
          >
            <CircleHelp aria-hidden="true" className="size-[18px]" />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="right" container={landmark.container}>
          Help and docs
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        container={landmark.container}
        side="right"
        align="end"
        className="w-[232px]"
      >
        <HelpMenuItems
          setupHref={setupHref}
          onShortcuts={onShortcuts}
          from={() => triggerRef.current}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
