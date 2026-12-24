'use client';

// Command palette (T1.3, T6.5, FR-123, prototype shell §3.8): opened with Cmd/Ctrl+K or the topbar
// search button. Pages and actions are filtered here (case-insensitive substring); flows, agents,
// contracts, runs and events come from a debounced server search of the workspace by name, ID or
// correlation ID. Actions the member's role does not allow are not offered (SPEC §2.1); the ones
// that open something on another page do it through a URL intent (D-147). Grouped in the
// prototype's order, at most 40 results.

import { useQuery } from '@tanstack/react-query';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@weir/ui';
import {
  Bot,
  Compass,
  Keyboard,
  type LucideIcon,
  Monitor,
  Moon,
  Play,
  Plus,
  ScrollText,
  Send,
  ShieldCheck,
  Sun,
  Users,
  Workflow,
  Zap,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { searchPaletteAction } from '../../actions/palette';
import { NAV_ITEMS, workspaceBase } from '../../lib/console-nav';
import {
  NO_PALETTE_ABILITIES,
  type PaletteAbilities,
  type PaletteActionIcon,
  type PaletteResultGroup,
  paletteNavActions,
  paletteResultEntries,
} from '../../lib/palette';
import { filterPalette, type PaletteEntry } from '../../lib/shell-prefs';
import { setThemePreference } from '../theme/use-theme';
import { Kbd } from './kbd';

interface Entry extends PaletteEntry {
  icon: LucideIcon;
  run: () => void;
  trail?: string;
  trailMono?: boolean;
}

const GROUPS = ['Pages', 'Actions', 'Flows', 'Agents', 'Contracts', 'Runs', 'Events'] as const;

const ACTION_ICONS: Record<PaletteActionIcon, LucideIcon> = {
  send: Send,
  plus: Plus,
  bot: Bot,
  'shield-check': ShieldCheck,
  users: Users,
};

const RESULT_ICONS: Record<PaletteResultGroup, LucideIcon> = {
  Flows: Workflow,
  Agents: Bot,
  Contracts: ScrollText,
  Runs: Play,
  Events: Zap,
};

/** Wait this long after the last key press before searching the workspace. */
const SEARCH_DEBOUNCE_MS = 150;

function useDebounced(value: string, ms: number) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

export function CommandPalette({
  open,
  onOpenChange,
  orgSlug,
  workspaceId,
  abilities = NO_PALETTE_ABILITIES,
  onShortcuts,
  onCloseAutoFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug: string;
  workspaceId: string;
  abilities?: PaletteAbilities | undefined;
  onShortcuts: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const searchText = useDebounced(query.trim(), SEARCH_DEBOUNCE_MS);
  const search = useQuery({
    queryKey: ['ws', workspaceId, 'palette', searchText],
    queryFn: async () => {
      const result = await searchPaletteAction({ org: orgSlug, ws: workspaceId }, searchText);
      if (!result.ok) throw new Error(result.error);
      return result.value;
    },
    enabled: open && searchText !== '',
    staleTime: 10_000,
    retry: false,
  });
  const searching = query.trim() !== '' && (searchText !== query.trim() || search.isFetching);

  const entries = useMemo<Entry[]>(() => {
    const base = workspaceBase(orgSlug, workspaceId);
    const pages: Entry[] = NAV_ITEMS.map((item) => ({
      id: `page:${item.key}`,
      group: 'Pages',
      label: item.label,
      icon: item.icon,
      run: () => router.push(`${base}/${item.key}`),
    }));
    const actions: Entry[] = paletteNavActions(base, abilities).map((action) => ({
      id: action.id,
      group: 'Actions',
      label: action.label,
      icon: ACTION_ICONS[action.icon],
      run: () => router.push(action.href),
    }));
    const themes: Entry[] = [
      { id: 'theme:light', label: 'Use light theme', icon: Sun, theme: 'light' as const },
      { id: 'theme:dark', label: 'Use dark theme', icon: Moon, theme: 'dark' as const },
      { id: 'theme:system', label: 'Use system theme', icon: Monitor, theme: 'system' as const },
    ].map(({ theme, ...entry }) => ({
      ...entry,
      group: 'Actions',
      run: () => setThemePreference(theme),
    }));
    actions.push(...themes);
    actions.push({
      id: 'setup',
      group: 'Actions',
      label: 'Setup guide',
      icon: Compass,
      run: () => router.push(`${base}/setup`),
    });
    actions.push({
      id: 'shortcuts',
      group: 'Actions',
      label: 'Keyboard shortcuts',
      icon: Keyboard,
      run: () => onShortcuts(),
    });
    const results: Entry[] =
      search.data && searchText !== ''
        ? paletteResultEntries(base, search.data).map((result) => ({
            ...result,
            icon: RESULT_ICONS[result.group],
            run: () => router.push(result.href),
          }))
        : [];
    return [...pages, ...actions, ...results];
  }, [orgSlug, workspaceId, router, onShortcuts, abilities, search.data, searchText]);

  const groups = filterPalette(entries, query, GROUPS);

  const changeOpen = (next: boolean) => {
    if (!next) setQuery('');
    onOpenChange(next);
  };

  const run = (entry: Entry) => {
    changeOpen(false);
    entry.run();
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={onCloseAutoFocus}
        className="top-[14vh] max-w-[calc(100%-2rem)] translate-y-0 gap-0 overflow-hidden rounded-xl bg-popover p-0 sm:max-w-[620px]"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Type to filter, use the arrow keys to choose and press Enter to go.
        </DialogDescription>
        {/* Filtering is ours (substring, grouped, capped), so cmdk's own fuzzy filter is off. */}
        <Command shouldFilter={false} loop className="rounded-none">
          <div className="flex items-center gap-2 border-b pr-3.5 [&_[data-slot=command-input-wrapper]]:h-12 [&_[data-slot=command-input-wrapper]]:flex-1 [&_[data-slot=command-input-wrapper]]:border-0 [&_input]:h-12 [&_input]:text-[15px]">
            <CommandInput
              value={query}
              onValueChange={setQuery}
              aria-label="Search"
              placeholder="Search pages, flows, agents, runs, events…"
            />
            <Kbd>Esc</Kbd>
          </div>
          <CommandList className="max-h-[380px] p-1.5">
            <CommandEmpty className="py-6 text-center text-muted-foreground text-sm">
              {searching
                ? 'Searching…'
                : search.isError
                  ? 'Search failed. Try again.'
                  : `No results for “${query.trim()}”.`}
            </CommandEmpty>
            {/* A failed workspace search is said, not passed off as "no results"; page and action
                matches stay. */}
            {groups.length > 0 && search.isError && !searching ? (
              <p role="status" className="px-2.5 py-2 text-muted-foreground text-sm">
                Search failed. Try again.
              </p>
            ) : null}
            {groups.map(({ group, entries: matches }) => (
              <CommandGroup key={group} heading={group}>
                {matches.map((entry) => {
                  const Icon = entry.icon;
                  return (
                    <CommandItem
                      key={entry.id}
                      value={entry.id}
                      onSelect={() => run(entry)}
                      className="gap-2.5 px-2.5 py-[9px] text-sm"
                    >
                      <Icon aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                      {entry.trail ? (
                        <span
                          className={cn(
                            'ml-auto shrink-0 text-muted-foreground text-xs',
                            entry.trailMono && 'font-mono',
                          )}
                        >
                          {entry.trail}
                        </span>
                      ) : null}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
