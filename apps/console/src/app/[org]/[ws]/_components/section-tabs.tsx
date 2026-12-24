'use client';

// The tab strip of Settings and Developers (`/settings/[tab]`, `/developers/[tab]`, CONVENTIONS §9):
// links, with the current one marked `aria-current="page"`. On narrow screens the strip scrolls
// sideways: the current tab is scrolled into view on load, and an edge fades while more tabs sit
// beyond it, so people can tell the strip scrolls.

import { cn } from '@weir/ui';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

export interface SectionTab {
  key: string;
  label: string;
  href: string;
}

const FADE_LEFT = '[mask-image:linear-gradient(to_right,transparent,black_32px)]';
const FADE_RIGHT = '[mask-image:linear-gradient(to_left,transparent,black_32px)]';
const FADE_BOTH =
  '[mask-image:linear-gradient(to_right,transparent,black_32px,black_calc(100%-32px),transparent)]';

export function SectionTabs({
  label,
  tabs,
  current,
}: {
  label: string;
  tabs: readonly SectionTab[];
  current: string;
}) {
  const strip = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useEffect(() => {
    const element = strip.current;
    if (!element) return;
    const active = element.querySelector<HTMLElement>('[aria-current="page"]');
    if (active) {
      const target = active.offsetLeft - (element.clientWidth - active.offsetWidth) / 2;
      element.scrollLeft = Math.max(0, target);
    }
    const measure = () =>
      setEdges({
        left: element.scrollLeft > 1,
        right: element.scrollLeft + element.clientWidth < element.scrollWidth - 1,
      });
    measure();
    element.addEventListener('scroll', measure, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(element);
    return () => {
      element.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  }, []);

  const fade =
    edges.left && edges.right
      ? FADE_BOTH
      : edges.left
        ? FADE_LEFT
        : edges.right
          ? FADE_RIGHT
          : undefined;

  return (
    <nav aria-label={label} className="mb-5">
      <ul
        ref={strip}
        className={cn('relative flex w-full items-center gap-4 overflow-x-auto border-b', fade)}
      >
        {tabs.map((item) => (
          <li key={item.key}>
            <Link
              href={item.href}
              aria-current={item.key === current ? 'page' : undefined}
              className={cn(
                '-mb-px inline-flex h-9 items-center whitespace-nowrap border-transparent border-b-2 px-0.5 font-medium text-[13.5px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background max-[900px]:h-11',
                'aria-[current=page]:border-foreground aria-[current=page]:text-foreground',
              )}
            >
              {item.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
