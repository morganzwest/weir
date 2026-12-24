'use client';

// Long lists of connected things, made findable (D-341): a toolbar (search, status and type
// filters with counts, sort, open or close every row) over rows that collapse to one line. One
// `BrowseProvider` can span several cards, as on Settings > Integrations, where each provider's
// card registers its items and the one toolbar filters them all. The rules themselves are pure, in
// `lib/browse.ts`.

import {
  Button,
  cn,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Search, SearchX, X } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  BROWSE_SORTS,
  type BrowseEntry,
  type BrowseResult,
  type BrowseSort,
  type BrowseState,
  browse,
  HEALTH_LABEL,
  HEALTHS,
  type Health,
  initiallyOpen,
  isFiltering,
  parseBrowse,
  SORT_LABEL,
  writeBrowse,
} from '../../lib/browse';

export interface BrowseKind {
  key: string;
  label: string;
}

interface BrowseContextValue {
  state: BrowseState;
  setState: (next: Partial<BrowseState>) => void;
  result: BrowseResult;
  total: number;
  noun: { one: string; other: string };
  placeholder: string;
  kinds: readonly BrowseKind[];
  register: (source: string, entries: readonly BrowseEntry[]) => void;
  isShown: (id: string) => boolean;
  /** Whether a source's card shows: it has matches, or nothing is filtered. */
  sourceShown: (source: string) => boolean;
  isOpen: (id: string) => boolean;
  toggle: (id: string) => void;
  setAllOpen: (open: boolean) => void;
  allOpen: boolean;
}

const BrowseContext = createContext<BrowseContextValue | null>(null);

export function useBrowse(): BrowseContextValue {
  const value = useContext(BrowseContext);
  if (!value) throw new Error('useBrowse is used outside a BrowseProvider');
  return value;
}

/** Registers a card's items with the nearest provider; re-registers when they change. */
export function useBrowseEntries(source: string, entries: readonly BrowseEntry[]) {
  const { register } = useBrowse();
  // The entries are rebuilt on every render; register only when what they say changes.
  const signature = JSON.stringify(entries);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `signature` stands for `entries`.
  useEffect(() => register(source, entries), [register, source, signature]);
}

export function BrowseProvider({
  noun,
  kinds = [],
  placeholder,
  initial,
  children,
}: {
  /** Hint in the search box, naming what it searches. */
  placeholder?: string;
  /** The items as the server rendered them, by source, so the first paint is already filtered. */
  initial: Record<string, readonly BrowseEntry[]>;
  /** What the items are called, e.g. { one: 'connection', other: 'connections' }. */
  noun: { one: string; other: string };
  /** The types of item, for the type filter; leave out when there is one type. */
  kinds?: readonly BrowseKind[];
  children: ReactNode;
}) {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const kindKeys = useMemo(() => kinds.map((kind) => kind.key), [kinds]);
  const [state, setFullState] = useState(() => parseBrowse(searchParams, kindKeys));
  const [sources, setSources] = useState(initial);
  // A short list opens whole, a long one only what needs attention, plus `?open=<id>`.
  const deepLink = useRef(searchParams.get('open'));
  const [open, setOpen] = useState<Set<string>>(() => {
    const all = Object.values(initial).flat();
    const first = initiallyOpen(all);
    const target = deepLink.current;
    if (target && all.some((entry) => entry.id === target)) first.add(target);
    return first;
  });
  const known = useRef(
    new Set(
      Object.values(initial)
        .flat()
        .map((entry) => entry.id),
    ),
  );

  const register = useCallback((source: string, entries: readonly BrowseEntry[]) => {
    setSources((previous) => ({ ...previous, [source]: entries }));
  }, []);

  const entries = useMemo(() => Object.values(sources).flat(), [sources]);
  const sourceOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const [source, list] of Object.entries(sources)) {
      for (const entry of list) map.set(entry.id, source);
    }
    return map;
  }, [sources]);

  // Scroll to `?open=<id>` once.
  useEffect(() => {
    const target = deepLink.current;
    if (!target) return;
    document
      .querySelector(`[data-browse-id="${CSS.escape(target)}"]`)
      ?.scrollIntoView({ block: 'start' });
  }, []);

  // Anything new (just added) opens, so the person sees what they made.
  useEffect(() => {
    const ids = new Set(entries.map((entry) => entry.id));
    const added = [...ids].filter((id) => !known.current.has(id));
    known.current = ids;
    if (added.length > 0) setOpen((previous) => new Set([...previous, ...added]));
  }, [entries]);

  const setState = useCallback(
    (next: Partial<BrowseState>) => {
      setFullState((previous) => {
        const merged = { ...previous, ...next };
        // Keep the address in step without a navigation, so a filtered list can be shared.
        const query = writeBrowse(new URLSearchParams(window.location.search), merged).toString();
        window.history.replaceState(
          window.history.state,
          '',
          `${pathname}${query ? `?${query}` : ''}${window.location.hash}`,
        );
        return merged;
      });
    },
    [pathname],
  );

  const result = useMemo(() => browse(entries, state), [entries, state]);
  const shownIds = useMemo(() => new Set(result.shown.map((entry) => entry.id)), [result]);
  const filtering = isFiltering(state);

  const value: BrowseContextValue = {
    state,
    setState,
    result,
    total: entries.length,
    noun,
    placeholder: placeholder ?? `Search ${noun.other}`,
    kinds,
    register,
    isShown: (id) => shownIds.has(id),
    sourceShown: (source) =>
      !filtering || result.shown.some((entry) => sourceOf.get(entry.id) === source),
    isOpen: (id) => open.has(id),
    toggle: (id) =>
      setOpen((previous) => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    setAllOpen: (all) =>
      setOpen((previous) => {
        const next = new Set(previous);
        for (const entry of result.shown) {
          if (all) next.add(entry.id);
          else next.delete(entry.id);
        }
        return next;
      }),
    allOpen: result.shown.length > 0 && result.shown.every((entry) => open.has(entry.id)),
  };

  return <BrowseContext.Provider value={value}>{children}</BrowseContext.Provider>;
}

const HEALTH_DOT: Record<Health, string> = {
  attention: 'bg-danger',
  untested: 'bg-warning',
  active: 'bg-success',
  paused: 'bg-muted-foreground',
};

function FilterChip({
  pressed,
  onClick,
  label,
  count,
  dot,
}: {
  pressed: boolean;
  onClick: () => void;
  label: string;
  count: number;
  dot?: string;
}) {
  return (
    <Button
      type="button"
      variant={pressed ? 'default' : 'outline'}
      size="xs"
      aria-pressed={pressed}
      onClick={onClick}
      className="shrink-0 whitespace-nowrap rounded-full"
    >
      {dot ? <span aria-hidden="true" className={cn('size-1.5 rounded-full', dot)} /> : null}
      {label}
      <span className={cn('tabular-nums', pressed ? 'opacity-80' : 'text-muted-foreground')}>
        {count}
      </span>
    </Button>
  );
}

/** Search, filters, sort and open or close all; hidden until there is more than one item. */
export function BrowseToolbar({ className }: { className?: string }) {
  const { state, setState, result, total, noun, placeholder, kinds, setAllOpen, allOpen } =
    useBrowse();
  const searchId = useId();
  if (total < 2) return null;
  const { healthCounts, kindCounts, shown } = result;
  const healths = HEALTHS.filter((health) => healthCounts[health] > 0 || state.health === health);
  const kindsWithItems = kinds.filter(
    (kind) => (kindCounts[kind.key] ?? 0) > 0 || state.kind === kind.key,
  );
  const word = (n: number) => (n === 1 ? noun.one : noun.other);

  return (
    <div className={cn('grid gap-2.5', className)}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[12rem] flex-1 max-sm:basis-full">
          <label htmlFor={searchId} className="sr-only">
            Search {noun.other}
          </label>
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id={searchId}
            type="search"
            value={state.q}
            onChange={(event) => setState({ q: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && state.q) {
                event.preventDefault();
                setState({ q: '' });
              }
            }}
            placeholder={placeholder}
            className="h-9 pr-8 pl-8 [&::-webkit-search-cancel-button]:hidden"
            autoComplete="off"
            spellCheck={false}
          />
          {state.q ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Clear the search"
              className="absolute top-1/2 right-1.5 -translate-y-1/2"
              onClick={() => setState({ q: '' })}
            >
              <X aria-hidden="true" />
            </Button>
          ) : null}
        </div>
        <Select value={state.sort} onValueChange={(sort) => setState({ sort: sort as BrowseSort })}>
          <SelectTrigger
            size="default"
            className="min-w-0 shrink max-sm:flex-1"
            aria-label="Sort by"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {BROWSE_SORTS.map((sort) => (
              <SelectItem key={sort} value={sort}>
                {SORT_LABEL[sort]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          className="shrink-0 whitespace-nowrap"
          disabled={shown.length === 0}
          onClick={() => setAllOpen(!allOpen)}
        >
          {allOpen ? <ChevronsDownUp aria-hidden="true" /> : <ChevronsUpDown aria-hidden="true" />}
          {/* Icon only on phones, so sort and this share a line under the search. */}
          <span className="max-sm:sr-only">{allOpen ? 'Collapse all' : 'Expand all'}</span>
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <fieldset className="flex min-w-0 flex-wrap items-center gap-1.5">
          <legend className="sr-only">Filter by status</legend>
          <FilterChip
            pressed={state.health === 'all'}
            onClick={() => setState({ health: 'all' })}
            label="All"
            count={healthCounts.all}
          />
          {healths.map((health) => (
            <FilterChip
              key={health}
              pressed={state.health === health}
              onClick={() => setState({ health: state.health === health ? 'all' : health })}
              label={HEALTH_LABEL[health]}
              count={healthCounts[health]}
              dot={HEALTH_DOT[health]}
            />
          ))}
        </fieldset>
        {kinds.length > 1 ? (
          <fieldset className="flex min-w-0 flex-wrap items-center gap-1.5">
            <legend className="sr-only">Filter by type</legend>
            <span aria-hidden="true" className="text-[12px] text-muted-foreground">
              Type
            </span>
            <FilterChip
              pressed={state.kind === 'all'}
              onClick={() => setState({ kind: 'all' })}
              label="All types"
              count={kindCounts.all ?? 0}
            />
            {kindsWithItems.map((kind) => (
              <FilterChip
                key={kind.key}
                pressed={state.kind === kind.key}
                onClick={() => setState({ kind: state.kind === kind.key ? 'all' : kind.key })}
                label={kind.label}
                count={kindCounts[kind.key] ?? 0}
              />
            ))}
          </fieldset>
        ) : null}
        <p role="status" className="ml-auto text-[12.5px] text-muted-foreground tabular-nums">
          {shown.length === total
            ? `${total} ${word(total)}`
            : `${shown.length} of ${total} ${word(total)}`}
        </p>
      </div>
    </div>
  );
}

/** Registers a card's items, for cards whose list changes in the browser. */
export function BrowseEntries({
  source,
  entries,
}: {
  source: string;
  entries: readonly BrowseEntry[];
}) {
  useBrowseEntries(source, entries);
  return null;
}

/** The items in the toolbar's order, as a list; nothing when the filters hide them all. */
export function BrowseList<T>({
  items,
  idOf,
  children,
  className,
}: {
  items: readonly T[];
  idOf: (item: T) => string;
  children: (item: T) => ReactNode;
  className?: string;
}) {
  const { result } = useBrowse();
  const byId = new Map(items.map((item) => [idOf(item), item]));
  const ordered = result.shown.flatMap((entry) => {
    const item = byId.get(entry.id);
    return item === undefined ? [] : [item];
  });
  if (ordered.length === 0) return null;
  return <ul className={cn('grid divide-y divide-border', className)}>{ordered.map(children)}</ul>;
}

/** Shown in place of the list when filters hide every item. */
export function BrowseNoMatches() {
  const { state, setState, result, total, noun } = useBrowse();
  if (total === 0 || result.shown.length > 0 || !isFiltering(state)) return null;
  return (
    <div className="grid justify-items-center gap-2 rounded-[14px] border border-dashed px-6 py-10 text-center">
      <SearchX aria-hidden="true" className="size-6 text-muted-foreground" />
      <h2 className="font-semibold text-[15px]">No {noun.other} match</h2>
      <p className="max-w-[420px] text-[13px] text-muted-foreground">
        {state.q.trim()
          ? `Nothing matches “${state.q.trim()}” with these filters. Check the spelling, or clear the filters to see all ${total}.`
          : `None of the ${total} ${noun.other} match these filters.`}
      </p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setState({ q: '', health: 'all', kind: 'all' })}
      >
        Clear filters
      </Button>
    </div>
  );
}

/**
 * One item as a row that opens for its details. The heading holds the toggle (the accordion
 * pattern), the summary sits inside it so the whole line opens the row, and the actions stay
 * beside it, outside the button, so they work while the row is closed.
 */
export function BrowseRow({
  id,
  headingId,
  headingLevel = 3,
  title,
  badge,
  summary,
  actions,
  children,
  className,
  ...data
}: {
  id: string;
  /** Id of the heading, for `aria-labelledby` elsewhere. */
  headingId: string;
  headingLevel?: 2 | 3;
  title: ReactNode;
  badge?: ReactNode;
  /** One line under the title: the facts that tell rows apart. Truncates. */
  summary?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
} & Record<`data-${string}`, string>) {
  const { isShown, isOpen, toggle } = useBrowse();
  const bodyId = useId();
  if (!isShown(id)) return null;
  const open = isOpen(id);
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <li
      {...data}
      data-browse-id={id}
      aria-labelledby={headingId}
      className={cn('grid scroll-mt-20 gap-3 py-3 first:pt-0 last:pb-0', className)}
    >
      <div className="flex min-w-0 items-start gap-3">
        <Heading className="m-0 min-w-[9rem] flex-1">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            onClick={() => toggle(id)}
            className="group grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 rounded-[10px] text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                'mt-0.5 size-4 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none',
                open && 'rotate-90',
              )}
            />
            <span className="grid min-w-0 gap-1">
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span
                  id={headingId}
                  className="min-w-0 max-w-full truncate font-semibold text-[14px] tracking-[-0.01em] group-hover:underline"
                >
                  {title}
                </span>
                {badge ? <span className="shrink-0">{badge}</span> : null}
              </span>
              {summary ? (
                <span className="block truncate font-normal text-[12.5px] text-muted-foreground">
                  {summary}
                </span>
              ) : null}
            </span>
          </button>
        </Heading>
        {actions ? (
          <div className="flex min-w-0 max-w-[50%] flex-[0_1_22rem]">{actions}</div>
        ) : null}
      </div>
      {open ? (
        <div id={bodyId} className="grid min-w-0 gap-3 pl-6">
          {children}
        </div>
      ) : null}
    </li>
  );
}
