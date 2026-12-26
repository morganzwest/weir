'use client';

// Account button and its menu (T1.3, FR-123, prototype shell §3.4): theme (Light, Dark, System per
// DECISIONS shell#2), Profile and security (two-factor and passkeys, T7.2, D-160), this
// organisation's notifications and out-of-office cover (D-280, D-281) and sign out. D-354: an
// avatar at the foot of the section rail on desktop (`variant="rail"`), a full row in the mobile
// More sheet; the setup guide and keyboard shortcuts moved to Help and docs.

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@weir/ui';
import { Bell, ChevronsUpDown, LogOut, Monitor, Moon, Plane, Sun, UserRound } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useRef } from 'react';
import { workspaceInitials } from '../../lib/console-nav';
import { parseThemePreference } from '../../lib/shell-prefs';
import { setThemePreference, useThemePreference } from '../theme/use-theme';
import { useLandmarkContainer } from './landmark-container';
import { railButtonClass } from './rail-button';
import type { ShellData } from './shell-data';

const THEME_OPTIONS = [
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'system', label: 'System', icon: Monitor },
] as const;

export function AccountMenu({
  user,
  profileHref,
  variant = 'row',
  onSignOut,
}: {
  user: ShellData['user'];
  /** Profile in the current workspace (`/{org}/{ws}/profile`, D-281). */
  profileHref: string;
  /** `rail`: the avatar alone on the section rail; `row`: avatar, name and email. */
  variant?: 'rail' | 'row';
  /** Called with the menu button, which gets focus back when the dialog closes. */
  onSignOut: (from: HTMLElement | null) => void;
}) {
  const rail = variant === 'rail';
  const theme = useThemePreference();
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
    // Not modal, so the rest of the shell is never aria-hidden with focusable content (axe).
    <DropdownMenu modal={false}>
      {rail ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger ref={setTrigger} className={railButtonClass} data-account-menu>
              <span
                aria-hidden="true"
                className="grid size-8 place-items-center rounded-full bg-rail-foreground font-bold text-rail text-xs"
              >
                {workspaceInitials(user.name)}
              </span>
              <span className="sr-only">{user.name}, account menu</span>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="right" container={landmark.container}>
            {user.name}
          </TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger
          ref={setTrigger}
          data-account-menu
          className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-sidebar-accent"
        >
          <span
            aria-hidden="true"
            className="grid size-8 flex-none place-items-center rounded-full bg-muted font-semibold text-xs"
          >
            {workspaceInitials(user.name)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-[13.5px]">{user.name}</span>
            <span className="block truncate text-muted-foreground text-xs">{user.email}</span>
          </span>
          {/* Named by its visible text plus the action (WCAG 2.5.3, prototype aria-label). */}
          <span className="sr-only">Account menu</span>
          <ChevronsUpDown aria-hidden="true" className="size-4 flex-none text-muted-foreground" />
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        container={landmark.container}
        align={rail ? 'end' : 'start'}
        side={rail ? 'right' : 'top'}
        className="w-[240px]"
      >
        <DropdownMenuLabel className="truncate px-2 py-1.5 font-medium text-muted-foreground text-xs">
          {user.email}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="px-2 py-1.5 font-medium text-muted-foreground text-xs">
          Theme
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          aria-label="Theme"
          value={theme}
          onValueChange={(value) => setThemePreference(parseThemePreference(value))}
        >
          {THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
            <DropdownMenuRadioItem key={value} value={value}>
              <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/account">
            <UserRound aria-hidden="true" />
            Profile and security
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href={`${profileHref}/notifications`}>
            <Bell aria-hidden="true" />
            Notifications
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link href={`${profileHref}/out-of-office`}>
            <Plane aria-hidden="true" />
            Out of office
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onSignOut(triggerRef.current)}>
          <LogOut aria-hidden="true" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
