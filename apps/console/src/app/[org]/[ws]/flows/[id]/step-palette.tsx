'use client';

// Step palette (T5.2, prototype build-pages §3.2): search, entries grouped by category from the
// step type registry (including entries a runtime step type offers), drag onto the canvas or click
// to add after the selected step.

import { cn, Input } from '@weir/ui';
import { GripVertical, Search } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import {
  CATEGORY_HEADINGS,
  CATEGORY_TILE,
  filterPalette,
  type NodeCategory,
  type PaletteEntry,
} from '../../../../../lib/flow-builder/registry';

/** MIME type of a palette drag; the payload is the entry key. */
export const PALETTE_MIME = 'application/x-weir-step';

export function StepPalette({
  entries,
  onAdd,
}: {
  entries: readonly PaletteEntry[];
  onAdd: (entry: PaletteEntry) => void;
}) {
  const [query, setQuery] = useState('');
  const helpId = useId();
  const groups = useMemo(() => {
    const map = new Map<NodeCategory, PaletteEntry[]>();
    for (const entry of filterPalette(entries, query)) {
      const list = map.get(entry.category) ?? [];
      list.push(entry);
      map.set(entry.category, list);
    }
    return [...map.entries()];
  }, [entries, query]);

  return (
    <div className="flex h-full flex-col">
      <div className="flex-none px-4 pt-4 pb-3">
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a step"
            aria-label="Find a step"
            aria-describedby={helpId}
            className="h-9 pl-8 text-[13.5px]"
          />
        </div>
        <p id={helpId} className="mt-2 text-[12px] text-muted-foreground leading-[1.45]">
          Drag onto the canvas, or click to add after the selected step.
        </p>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto border-t px-2 pb-3">
        {groups.length === 0 ? (
          <p className="px-2 py-4 text-center text-[13px] text-muted-foreground">No steps match.</p>
        ) : (
          groups.map(([category, items]) => (
            <section key={category} aria-label={CATEGORY_HEADINGS[category]}>
              <h2 className="flex items-baseline justify-between gap-2 px-2.5 pt-4 pb-1.5 font-semibold text-[11.5px] text-muted-foreground uppercase tracking-wide">
                {CATEGORY_HEADINGS[category]}
                {/* Lists announce their own length, so the count is visual only. */}
                <span aria-hidden="true" className="font-normal tabular-nums">
                  {items.length}
                </span>
              </h2>
              <ul className="flex flex-col gap-0.5">
                {items.map((entry) => {
                  const Icon = entry.icon;
                  return (
                    <li key={entry.key}>
                      <button
                        type="button"
                        draggable
                        title={entry.title ?? entry.description}
                        onDragStart={(event) => {
                          event.dataTransfer.setData(PALETTE_MIME, entry.key);
                          event.dataTransfer.effectAllowed = 'copy';
                        }}
                        onClick={() => onAdd(entry)}
                        className="group/step flex w-full cursor-grab items-start gap-3 rounded-[10px] px-2.5 py-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            'grid size-8 flex-none place-items-center rounded-[9px]',
                            CATEGORY_TILE[entry.category],
                          )}
                        >
                          <Icon className="size-4" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block font-semibold text-[13.5px] leading-[1.35]">
                            {entry.label}
                          </span>
                          <span className="line-clamp-2 text-[12px] text-muted-foreground leading-[1.4]">
                            {entry.description}
                          </span>
                        </span>
                        <GripVertical
                          aria-hidden="true"
                          className="mt-0.5 size-3.5 flex-none self-center text-muted-foreground opacity-0 transition-opacity group-hover/step:opacity-100 group-focus-visible/step:opacity-100 motion-reduce:transition-none"
                        />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))
        )}
      </div>
    </div>
  );
}
