'use client';

// Canvas context menus (T5.2, FR-62, D-157): renders the menu model from
// lib/flow-builder/context-menu.ts as a Radix dropdown menu anchored at the pointer (or at the
// focused step for Shift+F10 and the ContextMenu key). Step type submenus list the palette entries,
// dynamic ones included, with a search box. Also the two read-only dialogs some items open: the
// values a step provides and a contract trigger's schema.

import {
  type ContractField,
  contractJsonSchema,
  fieldPath,
  placeholderFor,
  stepSource,
  VALUE_TYPE_LABELS,
} from '@weir/schemas';
import {
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Input,
  JsonView,
} from '@weir/ui';
import { Search } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { MenuAction, MenuItem, MenuModel } from '../../../../../lib/flow-builder/context-menu';
import {
  type BuilderNode,
  CATEGORY_TILE,
  filterPalette,
  type PaletteEntry,
} from '../../../../../lib/flow-builder/registry';

export interface OpenMenu {
  /** Viewport position of the menu's top-left corner. */
  x: number;
  y: number;
  model: MenuModel;
  /** Where focus goes back to when the menu closes (keyboard opening). */
  returnFocus: HTMLElement | null;
  /** New for every opening, so the menu is positioned afresh. */
  key: number;
}

const DISABLED = 'data-[disabled]:pointer-events-auto';

function Item({
  item,
  onAction,
}: {
  item: MenuItem;
  onAction: (action: MenuAction, value?: string) => void;
}) {
  return (
    <DropdownMenuItem
      variant={item.destructive ? 'destructive' : 'default'}
      disabled={item.disabled !== undefined}
      title={item.disabled}
      className={DISABLED}
      onSelect={() => onAction(item.action, item.value)}
    >
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.disabled ? <span className="sr-only">. {item.disabled}</span> : null}
      {item.shortcut ? (
        <DropdownMenuShortcut aria-hidden="true" className="pl-4 tracking-normal">
          {item.shortcut}
        </DropdownMenuShortcut>
      ) : null}
    </DropdownMenuItem>
  );
}

/** Searchable list of step types for "Add step here" and the insert submenus. */
function StepPicker({
  entries,
  onPick,
}: {
  entries: readonly PaletteEntry[];
  onPick: (entry: PaletteEntry) => void;
}) {
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => filterPalette(entries, query), [entries, query]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => input.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape' || event.key === 'Tab') return;
    // Typing goes to the search box, not to the menu's type-ahead or submenu keys.
    event.stopPropagation();
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      list.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    } else if (event.key === 'Enter' && shown[0]) {
      event.preventDefault();
      onPick(shown[0]);
    }
  };

  return (
    <>
      <div className="relative p-1">
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          ref={input}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Find a step"
          aria-label="Find a step"
          className="h-8 pl-8 text-[13px]"
        />
      </div>
      <div ref={list} className="max-h-72 overflow-y-auto">
        {shown.length === 0 ? (
          <p className="px-2 py-3 text-center text-[13px] text-muted-foreground">No steps match.</p>
        ) : (
          shown.map((entry) => {
            const Icon = entry.icon;
            return (
              <DropdownMenuItem
                key={entry.key}
                title={entry.description}
                onSelect={() => onPick(entry)}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'grid size-6 flex-none place-items-center rounded-md',
                    CATEGORY_TILE[entry.category],
                  )}
                >
                  <Icon className="size-3.5" />
                </span>
                <span className="truncate">{entry.label}</span>
              </DropdownMenuItem>
            );
          })
        )}
      </div>
    </>
  );
}

export function CanvasMenu({
  menu,
  entries,
  onAction,
  onClose,
  container,
}: {
  /** The canvas region the menu is portalled into, so it stays inside a landmark. */
  container: HTMLElement | null;
  menu: OpenMenu | null;
  entries: readonly PaletteEntry[];
  onAction: (action: MenuAction, value?: string) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const content = useRef<HTMLDivElement>(null);
  const keyboard = menu?.returnFocus != null;
  const openKey = menu?.key;
  // Opened from the keyboard: focus the first item that can be used, as a native menu would.
  useEffect(() => {
    if (openKey === undefined || !keyboard) return;
    const frame = window.requestAnimationFrame(() =>
      content.current
        ?.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
        ?.focus(),
    );
    return () => window.cancelAnimationFrame(frame);
  }, [openKey, keyboard]);
  if (!menu) return null;
  const { model } = menu;
  return (
    <DropdownMenu key={menu.key} open modal={false} onOpenChange={(open) => !open && onClose()}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          tabIndex={-1}
          aria-label="Canvas actions"
          className="pointer-events-none fixed size-px opacity-0"
          style={{ left: menu.x, top: menu.y }}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={2}
        collisionPadding={8}
        ref={content}
        container={container}
        aria-labelledby={titleId}
        data-canvas-menu=""
        className="w-64"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const active = document.activeElement;
          if (menu.returnFocus && (!active || active === document.body)) {
            menu.returnFocus.focus();
          }
        }}
      >
        <DropdownMenuLabel className="pb-1">
          <span id={titleId} className="block truncate font-medium text-[13px]">
            {model.title}
          </span>
          <span className="block truncate font-normal text-[12px] text-muted-foreground">
            {model.subtitle}
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {model.entries.map((entry, index) => {
          const key = `${index}`;
          if (entry.kind === 'separator') return <DropdownMenuSeparator key={key} />;
          if (entry.kind === 'item') return <Item key={key} item={entry} onAction={onAction} />;
          if (entry.kind === 'steps') {
            return (
              <DropdownMenuSub key={key}>
                <DropdownMenuSubTrigger>{entry.label}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-64">
                  <StepPicker entries={entries} onPick={(e) => onAction(entry.action, e.key)} />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            );
          }
          return (
            <DropdownMenuSub key={key}>
              <DropdownMenuSubTrigger
                disabled={entry.disabled !== undefined}
                title={entry.disabled}
                className={DISABLED}
              >
                {entry.label}
                {entry.disabled ? <span className="sr-only">. {entry.disabled}</span> : null}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 min-w-44 overflow-y-auto">
                {entry.items.map((item, i) => (
                  <Item key={`${item.action}:${item.value ?? i}`} item={item} onAction={onAction} />
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "Values this step provides": the step's output fields from the shared flow-values module. */
export function StepValuesDialog({
  node,
  onOpenChange,
}: {
  node: BuilderNode | null;
  onOpenChange: (open: boolean) => void;
}) {
  const source = node ? stepSource(node) : null;
  return (
    <Dialog open={node !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Values this step provides</DialogTitle>
          <DialogDescription>
            Later steps can use these values from “{node?.name}”.
          </DialogDescription>
        </DialogHeader>
        {source && source.fields.length > 0 ? (
          <ul
            // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable (WCAG 2.1.1).
            tabIndex={0}
            aria-label="Values"
            className="flex max-h-80 flex-col gap-1 overflow-y-auto"
          >
            {source.fields.map((field) => (
              <li
                key={field.segments.join('.')}
                className="flex items-baseline justify-between gap-3 rounded-md border px-3 py-2 text-[13px]"
              >
                <span className="min-w-0">
                  <span className="block font-medium">{field.label}</span>
                  <code className="block truncate font-mono text-[11.5px] text-muted-foreground">
                    {placeholderFor(fieldPath(source, field))}
                  </code>
                </span>
                <span className="flex-none text-muted-foreground">
                  {VALUE_TYPE_LABELS[field.type].one}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-muted-foreground">
            This step does not declare its values. Later steps can still read whatever it returns.
          </p>
        )}
        {source && source.fields.length > 0 && source.open.length > 0 ? (
          <p className="text-[12.5px] text-muted-foreground">
            It can return more fields than these; their type is only known when it runs.
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export interface SchemaContract {
  name: string;
  title: string;
  version: number;
  fields: ContractField[];
}

/** "View contract schema" for a contract trigger. */
export function ContractSchemaDialog({
  contract,
  open,
  onOpenChange,
}: {
  contract: SchemaContract | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Contract schema</DialogTitle>
          <DialogDescription>
            {contract
              ? `${contract.title} (${contract.name} v${contract.version}): the data this flow starts with.`
              : 'The contract this trigger uses was not found.'}
          </DialogDescription>
        </DialogHeader>
        {contract ? (
          <JsonView
            value={contractJsonSchema(contract.title, contract.fields)}
            label="Contract schema"
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
