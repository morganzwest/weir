'use client';

// The side rail of Settings and Developers (D-338). From `xl` up it is a column beside the page:
// a filter box, then the registry's groups with the current page marked `aria-current="page"`.
// Below `xl` there is no room for a column, so the rail becomes one button naming the current page
// that opens every page in a menu, grouped the same way. Labels never wrap: a long one is cut with
// an ellipsis and shown whole in its tooltip, and a badge beside it never shrinks.

import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@weir/ui';
import { ChevronsUpDown, Search } from 'lucide-react';
import Link from 'next/link';
import { Fragment, type ReactNode, useId, useState } from 'react';
import { filterRail, type RailGroup } from '../../../../lib/console-nav';

export interface RailLink {
  label: string;
  href: string;
}

export function SectionRail({
  title,
  subtitle,
  groups,
  base,
  current,
  links = [],
  badges = {},
}: {
  /** The area: "Settings" or "Developers". Also the rail's accessible name. */
  title: string;
  subtitle?: string;
  groups: readonly RailGroup<string>[];
  /** `/{org}/{ws}/{area}`; a page's link is `{base}/{key}`. */
  base: string;
  current: string;
  /** Pages outside the area listed under "You" (Profile). */
  links?: readonly RailLink[];
  /** Small counts or states beside a page's label, by page key (e.g. "1 failing"). */
  badges?: Readonly<Record<string, ReactNode>>;
}) {
  const [query, setQuery] = useState('');
  const filterId = useId();
  const shown = filterRail(groups, query);
  const shownLinks = query.trim()
    ? links.filter((link) => link.label.toLowerCase().includes(query.trim().toLowerCase()))
    : links;
  const currentLabel =
    groups.flatMap((group) => group.pages).find((page) => page.key === current)?.label ?? title;

  return (
    <>
      {/* Below xl: one button that opens every page. */}
      <div className="xl:hidden">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" className="h-11 w-full justify-between gap-2 sm:w-72">
              <span className="min-w-0 truncate">
                <span className="text-muted-foreground">{title}: </span>
                {currentLabel}
              </span>
              <ChevronsUpDown aria-hidden="true" className="shrink-0 opacity-60" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[70vh] w-72 overflow-y-auto">
            {groups.map((group, index) => (
              <Fragment key={group.label ?? index}>
                {index > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuGroup>
                  {group.label ? <DropdownMenuLabel>{group.label}</DropdownMenuLabel> : null}
                  {group.pages.map((page) => (
                    <DropdownMenuItem key={page.key} asChild>
                      <Link
                        href={`${base}/${page.key}`}
                        aria-current={page.key === current ? 'page' : undefined}
                        className="flex items-center gap-2 aria-[current=page]:font-semibold"
                      >
                        <span className="min-w-0 flex-1 truncate">{page.label}</span>
                        {badges[page.key] ?? null}
                      </Link>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </Fragment>
            ))}
            {links.length > 0 ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel>You</DropdownMenuLabel>
                  {links.map((link) => (
                    <DropdownMenuItem key={link.href} asChild>
                      <Link href={link.href}>{link.label}</Link>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuGroup>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* xl and up: the column. */}
      <nav
        aria-label={title}
        className="hidden w-56 shrink-0 flex-col gap-5 self-start xl:sticky xl:top-4 xl:flex"
      >
        <div className="flex min-w-0 flex-col gap-0.5 px-2.5">
          <p className="truncate font-bold font-heading text-xl leading-8">{title}</p>
          {subtitle ? <p className="truncate text-muted-foreground text-xs">{subtitle}</p> : null}
        </div>
        <div className="relative">
          <label htmlFor={filterId} className="sr-only">
            Find a page in {title}
          </label>
          <Search
            aria-hidden="true"
            className="-translate-y-1/2 pointer-events-none absolute top-1/2 left-2.5 size-3.5 text-muted-foreground"
          />
          <input
            id={filterId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={`Find in ${title.toLowerCase()}`}
            className="h-8 w-full rounded-[10px] border border-input bg-card pr-2.5 pl-8 text-[13px] outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
          />
        </div>
        {shown.length === 0 && shownLinks.length === 0 ? (
          <p className="px-2.5 text-[13px] text-muted-foreground" role="status">
            No page matches “{query.trim()}”.
          </p>
        ) : null}
        {shown.map((group, index) => (
          <RailGroupList key={group.label ?? index} label={group.label}>
            {group.pages.map((page) => (
              <RailItem
                key={page.key}
                href={`${base}/${page.key}`}
                label={page.label}
                current={page.key === current}
                badge={badges[page.key]}
              />
            ))}
          </RailGroupList>
        ))}
        {shownLinks.length > 0 ? (
          <RailGroupList label="You">
            {shownLinks.map((link) => (
              <RailItem key={link.href} href={link.href} label={link.label} current={false} />
            ))}
          </RailGroupList>
        ) : null}
      </nav>
    </>
  );
}

function RailGroupList({ label, children }: { label: string | null; children: ReactNode }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-0.5">
      {label ? (
        <p
          id={id}
          className="px-2.5 pb-1 font-bold text-[11px] text-muted-foreground uppercase tracking-[0.06em]"
        >
          {label}
        </p>
      ) : null}
      <ul aria-labelledby={label ? id : undefined} className="flex flex-col gap-0.5">
        {children}
      </ul>
    </div>
  );
}

function RailItem({
  href,
  label,
  current,
  badge,
}: {
  href: string;
  label: string;
  current: boolean;
  badge?: ReactNode;
}) {
  return (
    <li>
      <Link
        href={href}
        title={label}
        aria-current={current ? 'page' : undefined}
        className={cn(
          // A transparent border on every item, so the current one does not shift by a pixel.
          'flex h-8 min-w-0 items-center gap-2 rounded-lg border border-transparent px-2.5 text-[14px] outline-none',
          'hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
          'aria-[current=page]:border-border aria-[current=page]:bg-card aria-[current=page]:font-semibold aria-[current=page]:shadow-xs',
        )}
      >
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {badge ? <span className="shrink-0">{badge}</span> : null}
      </Link>
    </li>
  );
}
