'use client';

// Top bar breadcrumbs (T1.3, D-354): `{section} / {page}`, or the section, the linked list page and
// the record on detail pages (its name from <BreadcrumbLabel>). The workspace is in the side
// panel's switcher, so it is not repeated here. At 600 px and below only the current crumb shows
// (shell#10); an earlier crumb truncates at 160 px and the full text is in its title.

import { cn } from '@weir/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment } from 'react';
import { breadcrumbsFor } from '../../lib/console-nav';
import { useBreadcrumbLabel } from './breadcrumb-label';

export function Breadcrumbs() {
  const pathname = usePathname();
  const crumbs = breadcrumbsFor(pathname, useBreadcrumbLabel(pathname));
  const last = crumbs.length - 1;
  return (
    <nav aria-label="Breadcrumb" className="min-w-0">
      <ol className="flex items-center gap-1.5 overflow-hidden whitespace-nowrap text-muted-foreground text-sm">
        {crumbs.map((crumb, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: positions are fixed (section, page, record)
          <Fragment key={index}>
            {index > 0 && (
              <li aria-hidden="true" className="max-[600px]:hidden">
                /
              </li>
            )}
            <li
              className={cn(
                'min-w-0',
                index < last && 'max-w-[160px] flex-none max-[600px]:hidden',
              )}
              title={index < last ? crumb.label : undefined}
            >
              {index === last ? (
                <span aria-current="page" className="block truncate font-medium text-foreground">
                  {crumb.label}
                </span>
              ) : crumb.href ? (
                <Link
                  href={crumb.href}
                  className="block truncate rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {crumb.label}
                </Link>
              ) : (
                <span className="block truncate">{crumb.label}</span>
              )}
            </li>
          </Fragment>
        ))}
      </ol>
    </nav>
  );
}
