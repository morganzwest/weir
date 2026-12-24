'use client';

// The console's app shell (T1.3, FR-03, FR-122, FR-123, D-354): the section rail (64 px, Carbon),
// the side panel with the section's pages (224 px, hidden with "[" or its button; the state is the
// `weir.sidebar` cookie), and the top bar with breadcrumbs, search and New. At 900 px and below the
// rail and panel give way to a tab bar of sections with bottom sheets, and the bell moves to the top
// bar. Also the shell's dialogs: command palette, keyboard shortcuts and sign out.

import { Button, cn } from '@weir/ui';
import { PanelLeft, Search } from 'lucide-react';
import { usePathname } from 'next/navigation';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type NavSectionKey,
  navSection,
  sectionForPath,
  workspaceBase,
} from '../../lib/console-nav';
import { SIDEBAR_COOKIE, shortcut } from '../../lib/shell-prefs';
import { useAttentionCounts } from './attention-counts';
import { BreadcrumbLabelProvider } from './breadcrumb-label';
import { Breadcrumbs } from './breadcrumbs';
import { CommandPalette } from './command-palette';
import { Kbd } from './kbd';
import { type MobileSheet, MobileSheets, MobileTabBar } from './mobile-nav';
import { NewMenu } from './new-menu';
import { NotificationsButton } from './notifications-button';
import { RecordVisits } from './panel-records';
import { SectionRail } from './section-rail';
import type { ShellData } from './shell-data';
import { ShortcutsDialog } from './shortcuts-dialog';
import { SidePanel } from './side-panel';
import { SignOutDialog } from './sign-out-dialog';

/** Below this the rail and panel give way to the tab bar (the prototype's drawer breakpoint). */
const NARROW = '(max-width: 900px)';

function subscribeNarrow(onChange: () => void) {
  const query = window.matchMedia(NARROW);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

/** True at 900 px and below; false on the server (the CSS handles the first paint). */
function useNarrow() {
  return useSyncExternalStore(
    subscribeNarrow,
    () => window.matchMedia(NARROW).matches,
    () => false,
  );
}

function saveCollapsed(collapsed: boolean) {
  // biome-ignore lint/suspicious/noDocumentCookie: a UI preference read by the server layout
  document.cookie = `${SIDEBAR_COOKIE}=${collapsed ? 'collapsed' : 'expanded'}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

/** Where "[" must keep its usual meaning: typing, the flow canvas, an open dialog or menu. */
function keepsKeys(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.closest('input, textarea, select, [role="application"], [role="menu"]')) return true;
  return document.querySelector('[role="dialog"][data-state="open"]') !== null;
}

export function AppShell({
  data,
  initialCollapsed,
  children,
}: {
  data: ShellData;
  initialCollapsed: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  // The flow builder fills the whole view; every other page keeps the 1400 px reading width.
  const fullWidth = /\/flows\/[^/]+\/?$/.test(pathname);
  const narrow = useNarrow();
  const counts = useAttentionCounts(data);
  const base = workspaceBase(data.org.slug, data.workspace.id);
  const panelId = useId();
  /** The panel is hidden (the cookie's `collapsed`). */
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  /** A section chosen on the rail, kept until the next page: it shows without navigating. */
  const [picked, setPicked] = useState<{ section: NavSectionKey; path: string } | null>(null);
  const pageSection = sectionForPath(pathname);
  const shown = picked && picked.path === pathname ? picked.section : pageSection;
  const [sheet, setSheet] = useState<MobileSheet>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const viewRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const lastPath = useRef(pathname);
  const paletteOpenRef = useRef(false);
  paletteOpenRef.current = paletteOpen;

  // The shell's dialogs have no Radix trigger, so they hand focus back themselves: to what was
  // focused when they opened, or to the menu button they were opened from.
  const returnFocus = useRef<HTMLElement | null>(null);
  /** The page a dialog was opened on: if it closes on another, the new page gets focus. */
  const returnPath = useRef(pathname);
  const rememberFocus = useCallback((target?: HTMLElement | null) => {
    const active = document.activeElement;
    returnFocus.current = target ?? (active instanceof HTMLElement ? active : null);
    returnPath.current = lastPath.current;
  }, []);
  const restoreFocus = useCallback((event: Event) => {
    event.preventDefault();
    if (lastPath.current !== returnPath.current) {
      mainRef.current?.focus({ preventScroll: true });
      return;
    }
    if (returnFocus.current?.isConnected) returnFocus.current.focus();
  }, []);

  // Every route change (not the first render) closes the sheets and the palette, scrolls the view
  // to the top and moves focus to the new page, so keyboard and screen reader users start there
  // rather than on the link or palette they came from (WCAG 2.4.3). A dialog closing on the same
  // change hands focus back first; this runs after it.
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    setSheet(null);
    setPaletteOpen(false);
    viewRef.current?.scrollTo({ top: 0 });
    const frame = window.requestAnimationFrame(() => {
      const main = mainRef.current;
      const active = document.activeElement;
      // Focus the page wherever focus was left, except inside the page itself or in a dialog (one
      // opened by a URL intent, or the closing sheet, which hands focus to the page itself).
      if (
        !main ||
        (active && (main.contains(active) || active.closest('[role="dialog"][data-state="open"]')))
      ) {
        return;
      }
      main.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pathname]);

  const setPanelHidden = useCallback((hidden: boolean) => {
    setCollapsed(hidden);
    saveCollapsed(hidden);
  }, []);

  // Cmd/Ctrl+K toggles the palette from anywhere, including inside inputs. "[" shows or hides the
  // side panel (D-354), except where it is typed or the canvas uses it.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        if (paletteOpenRef.current) {
          setPaletteOpen(false);
          return;
        }
        rememberFocus();
        setShortcutsOpen(false);
        setPaletteOpen(true);
        return;
      }
      if (
        event.key === '[' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.defaultPrevented &&
        !window.matchMedia(NARROW).matches &&
        !keepsKeys(event.target)
      ) {
        event.preventDefault();
        setCollapsed((hidden) => {
          saveCollapsed(!hidden);
          return !hidden;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [rememberFocus]);

  // The sheets are for narrow screens only; widening the window closes them.
  useEffect(() => {
    if (!narrow) setSheet(null);
  }, [narrow]);

  /** A rail section: show it in the panel; the one already shown hides the panel. */
  const chooseSection = (key: NavSectionKey) => {
    if (!collapsed && key === shown) {
      setPanelHidden(true);
      return;
    }
    setPicked({ section: key, path: pathname });
    if (collapsed) setPanelHidden(false);
  };

  /** From Help (its button gets focus back) or the palette (keeps its target). */
  const openShortcuts = useCallback(
    (from?: HTMLElement | null) => {
      if (from) rememberFocus(from);
      setSheet(null);
      setShortcutsOpen(true);
    },
    [rememberFocus],
  );
  const openSignOut = useCallback(
    (from: HTMLElement | null) => {
      rememberFocus(from);
      setSheet(null);
      setSignOutOpen(true);
    },
    [rememberFocus],
  );
  /** A tab bar sheet; closing it on the same page hands focus back to its tab. */
  const openSheet = (next: MobileSheet) => {
    if (next !== null && sheet === null) rememberFocus();
    setSheet(next);
  };
  const openPalette = () => {
    rememberFocus();
    setPaletteOpen(true);
  };

  return (
    <BreadcrumbLabelProvider>
      {/* The first Tab stop: past the rail, panel and top bar straight to the page (WCAG 2.4.1). */}
      {/* In a landmark of its own, so axe never finds it outside one (region). */}
      <nav aria-label="Skip link">
        <a
          href="#view"
          className="sr-only rounded-md bg-background px-3 py-2 font-medium text-sm shadow-md outline-none ring-2 ring-ring focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100]"
        >
          Skip to content
        </a>
      </nav>
      <RecordVisits workspaceId={data.workspace.id} />
      <div
        data-panel={collapsed ? 'hidden' : 'shown'}
        className="flex h-dvh [--shell-chrome:52px] max-[900px]:[--shell-chrome:calc(56px+60px+env(safe-area-inset-bottom))]"
      >
        <aside aria-label="Navigation" className="hidden h-dvh flex-none min-[901px]:flex">
          <SectionRail
            data={data}
            counts={counts}
            highlighted={collapsed ? pageSection : shown}
            panelId={panelId}
            panelOpen={!collapsed}
            onSection={chooseSection}
            onShortcuts={openShortcuts}
            onSignOut={openSignOut}
          />
          {collapsed ? null : (
            <div className="h-dvh border-r">
              <SidePanel
                id={panelId}
                section={navSection(shown)}
                data={data}
                counts={counts}
                onHide={() => setPanelHidden(true)}
              />
            </div>
          )}
        </aside>

        <div className="flex h-dvh min-w-0 flex-1 flex-col overflow-hidden">
          <header className="grid h-[52px] flex-none grid-cols-[minmax(0,1fr)_minmax(0,520px)_minmax(0,1fr)] items-center gap-4 border-b bg-background pr-5 pl-3 max-[1100px]:grid-cols-[minmax(0,1fr)_auto] max-[900px]:h-14 max-[900px]:gap-2 max-[900px]:pr-2 max-[900px]:pl-4">
            <div className="flex min-w-0 items-center gap-2">
              <Button
                variant="ghost"
                size="icon"
                aria-label="Side panel"
                aria-controls={collapsed ? undefined : panelId}
                aria-expanded={!collapsed}
                aria-keyshortcuts="["
                title="Show or hide the side panel ([)"
                onClick={() => setPanelHidden(!collapsed)}
                className="size-8 flex-none max-[900px]:hidden"
              >
                <PanelLeft aria-hidden="true" />
              </Button>
              <Breadcrumbs />
            </div>
            <Button
              variant="outline"
              aria-keyshortcuts={data.isMac ? 'Meta+K' : 'Control+K'}
              onClick={openPalette}
              data-search-button
              className="h-[34px] w-full min-w-0 justify-start gap-2 border-input bg-card px-2 pl-3 font-normal text-[13.5px] text-muted-foreground max-[1100px]:hidden"
            >
              <Search aria-hidden="true" />
              {/* The visible words are the name (WCAG 2.5.3). */}
              <span className="truncate">Search or type a command…</span>
              <Kbd aria-hidden="true" className="ml-auto">
                {shortcut(data.isMac, 'K')}
              </Kbd>
            </Button>
            <div className="flex min-w-0 items-center justify-end gap-2">
              <Button
                variant="outline"
                size="icon"
                aria-label="Search or type a command"
                aria-keyshortcuts={data.isMac ? 'Meta+K' : 'Control+K'}
                onClick={openPalette}
                className="hidden size-9 max-[1100px]:inline-flex pointer-coarse:size-11"
              >
                <Search aria-hidden="true" />
              </Button>
              <div className="max-[900px]:hidden">
                <NewMenu base={base} abilities={data.palette} />
              </div>
              {narrow ? (
                <NotificationsButton
                  orgSlug={data.org.slug}
                  workspaceId={data.workspace.id}
                  initialMenu={data.notifications}
                />
              ) : null}
            </div>
          </header>
          <div ref={viewRef} className="relative min-h-0 flex-1 overflow-auto">
            <main
              ref={mainRef}
              id="view"
              tabIndex={-1}
              className={cn(
                'mx-auto px-6 pt-6 pb-12 outline-none max-[900px]:px-4 max-[900px]:pt-4 max-[900px]:pb-10',
                fullWidth ? 'max-w-none' : 'max-w-[1400px]',
              )}
            >
              {children}
            </main>
          </div>
          <MobileTabBar counts={counts} current={pageSection} sheet={sheet} onSheet={openSheet} />
        </div>

        {narrow ? (
          <MobileSheets
            data={data}
            counts={counts}
            sheet={sheet}
            onSheet={openSheet}
            onShortcuts={openShortcuts}
            onSignOut={openSignOut}
            onCloseAutoFocus={restoreFocus}
          />
        ) : null}

        <CommandPalette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          orgSlug={data.org.slug}
          workspaceId={data.workspace.id}
          abilities={data.palette}
          onShortcuts={openShortcuts}
          onCloseAutoFocus={restoreFocus}
        />
        <ShortcutsDialog
          open={shortcutsOpen}
          onOpenChange={setShortcutsOpen}
          onCloseAutoFocus={restoreFocus}
          isMac={data.isMac}
        />
        <SignOutDialog
          hasAuthenticator={data.user.twoFactorEnabled === true}
          open={signOutOpen}
          onOpenChange={setSignOutOpen}
          onCloseAutoFocus={restoreFocus}
        />
      </div>
    </BreadcrumbLabelProvider>
  );
}
