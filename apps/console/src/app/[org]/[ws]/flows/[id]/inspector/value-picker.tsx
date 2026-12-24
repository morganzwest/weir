'use client';

// The value picker (T5.3, D-153): a panel to the left of the inspector that lists what a template
// setting can read (the trigger, earlier steps, this run), then one source's fields split into
// those that fit the setting's type, those of unknown type and the rest (shown, not selectable).
// Search covers every field of every source. Picking returns the path; the caller stores it as
// the unchanged template text.

import {
  type DataPath,
  fieldPath,
  formatPath,
  misfitReason,
  parsePath,
  type SettingType,
  VALUE_TYPE_LABELS,
  type ValueField,
  type ValueSource,
  type ValueType,
} from '@weir/schemas';
import { Button, cn, Input, Popover, PopoverAnchor, PopoverContent } from '@weir/ui';
import {
  Braces,
  Brackets,
  CaseSensitive,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  CirclePlay,
  Clock,
  Hash,
  IterationCw,
  List,
  type LucideIcon,
} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { CATEGORY_TILE, nodeTypes } from '../../../../../../lib/flow-builder/registry';
import {
  fitCountLabel,
  type PickerSource,
  pickerGroups,
  sampleText,
  searchValues,
  splitFields,
} from '../../../../../../lib/flow-builder/value-picker';
import { useValuePickerScope } from './value-scope';

const TYPE_ICONS: Readonly<Record<ValueType | SettingType, LucideIcon>> = {
  text: CaseSensitive,
  json: Braces,
  number: Hash,
  integer: Hash,
  boolean: Check,
  datetime: Clock,
  date: Clock,
  time: Clock,
  enum: List,
  object: Braces,
  array: Brackets,
  list: Brackets,
  unknown: CircleHelp,
};

const typeWord = (type: ValueType | SettingType) => VALUE_TYPE_LABELS[type].one;

function TypeIcon({ type, className }: { type: ValueType | SettingType; className?: string }) {
  const Icon = TYPE_ICONS[type];
  return <Icon aria-hidden="true" className={cn('size-3.5 flex-none', className)} />;
}

/** The setting's expected type, as in the mockup ("# number"). */
function TypeTag({ type }: { type: SettingType }) {
  return (
    <span className="inline-flex flex-none items-center gap-1 rounded-md border bg-muted px-1.5 py-0.5 font-medium text-[11.5px] text-muted-foreground">
      <TypeIcon type={type} className="size-3" />
      {typeWord(type)}
    </span>
  );
}

function SourceIcon({ source }: { source: ValueSource }) {
  if (source.group === 'run' || source.group === 'item') {
    const Icon = source.group === 'run' ? CirclePlay : IterationCw;
    return (
      <span
        aria-hidden="true"
        className="grid size-7 flex-none place-items-center rounded-md bg-muted text-muted-foreground"
      >
        <Icon className="size-4" />
      </span>
    );
  }
  const definition = nodeTypes.resolve(source.nodeType ?? 'trigger');
  const Icon = definition.icon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-7 flex-none place-items-center rounded-md',
        CATEGORY_TILE[definition.category],
      )}
    >
      <Icon className="size-4" />
    </span>
  );
}

const ITEM = '[data-picker-item]';

/** Rows of the picker take focus with the arrow keys; disabled rows are skipped. */
function moveFocus(container: HTMLElement, step: 1 | -1) {
  const items = Array.from(container.querySelectorAll<HTMLElement>(ITEM)).filter(
    (el) => !(el as HTMLButtonElement).disabled,
  );
  if (items.length === 0) return;
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next = items[(index + step + items.length) % items.length];
  next?.focus();
}

export interface ValuePickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The setting's label ("Amount"), for "for Amount" and "Fits Amount". */
  label: string;
  type: SettingType;
  /** D-247: the setting may read the list item (a For each step's inputs). */
  item?: boolean;
  onPick: (path: DataPath) => void;
  /** The field the panel is positioned against (it stays open when the field is clicked). */
  anchorRef: RefObject<HTMLElement | null>;
  /** Where focus goes when the panel closes. */
  onReturnFocus: () => void;
  children: ReactNode;
}

export function ValuePicker({
  open,
  onOpenChange,
  label,
  type,
  item = false,
  onPick,
  anchorRef,
  onReturnFocus,
  children,
}: ValuePickerProps) {
  const scope = useValuePickerScope();
  const [query, setQuery] = useState('');
  const [sourceId, setSourceId] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // Every opening starts at the list of sources with an empty search.
  useEffect(() => {
    if (open) {
      setQuery('');
      setSourceId(null);
    }
  }, [open]);

  const groups = useMemo(() => {
    if (!scope) return { item: [], trigger: [], steps: [], run: [] };
    const all = pickerGroups(scope.draft, scope.node.id, type, scope.valueCtx, { item });
    // D-256: a Jev's templates read the event only.
    return scope.eventOnly ? { item: [], trigger: all.trigger, steps: [], run: [] } : all;
  }, [scope, type, item]);
  const all = [...groups.item, ...groups.trigger, ...groups.steps, ...groups.run];
  const current = all.find((entry) => entry.source.id === sourceId)?.source;

  const pick = (path: DataPath) => {
    onPick(path);
    onOpenChange(false);
  };

  const focusFirst = () =>
    window.requestAnimationFrame(() => {
      const first = bodyRef.current?.querySelector<HTMLElement>(`${ITEM}:not([disabled])`);
      (first ?? searchRef.current)?.focus();
    });

  const openSource = (id: string) => {
    setSourceId(id);
    focusFirst();
  };
  const back = () => {
    const was = sourceId;
    setSourceId(null);
    window.requestAnimationFrame(() =>
      bodyRef.current
        ?.querySelector<HTMLElement>(`[data-source-id="${CSS.escape(was ?? '')}"]`)
        ?.focus(),
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const inText = target instanceof HTMLInputElement;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(event.currentTarget, event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'ArrowRight' && !inText && target.dataset.sourceId) {
      event.preventDefault();
      openSource(target.dataset.sourceId);
      return;
    }
    const emptyInput = inText && (target as HTMLInputElement).value === '';
    if ((event.key === 'Backspace' || event.key === 'ArrowLeft') && current) {
      if (!inText || (emptyInput && event.key === 'Backspace')) {
        event.preventDefault();
        back();
      }
    }
  };

  const hits = query.trim() === '' ? null : searchValues(groups, query, type);
  const nodeName = scope?.node.name ?? 'this step';

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent
        side="left"
        align="start"
        sideOffset={20}
        collisionPadding={12}
        aria-label={`Choose a value for ${label}`}
        className="flex max-h-[min(560px,var(--radix-popover-content-available-height))] w-[340px] flex-col p-0"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          searchRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onReturnFocus();
        }}
        onInteractOutside={(event) => {
          // Clicking the field itself keeps the panel open (the field toggles it).
          const target = event.target as Node | null;
          if (target && anchorRef.current?.contains(target)) event.preventDefault();
        }}
        onKeyDown={onKeyDown}
      >
        <div className="flex flex-col gap-2 border-b p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-semibold text-[13.5px]">Choose a value</p>
              <p className="truncate text-[12px] text-muted-foreground">for {label}</p>
            </div>
            <TypeTag type={type} />
          </div>
          <Input
            ref={searchRef}
            data-picker-item=""
            type="search"
            aria-label="Search all values"
            placeholder="Search all values, e.g. amount"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 text-[13px]"
          />
        </div>
        <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {hits ? (
            <SearchResults hits={hits} type={type} pick={pick} />
          ) : current ? (
            <SourceFields source={current} type={type} label={label} pick={pick} back={back} />
          ) : (
            <SourceList groups={groups} type={type} openSource={openSource} />
          )}
        </div>
        {!hits && !current && !scope?.eventOnly ? (
          <p className="border-t px-3 py-2 text-[11.5px] text-muted-foreground">
            Steps after {nodeName} aren’t available here.
          </p>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

// ---------------------------------------------------------------------------------------------

function Heading({ children }: { children: ReactNode }) {
  return (
    <h3 className="px-2 pt-2 pb-1 font-medium text-[10.5px] text-muted-foreground uppercase tracking-wide">
      {children}
    </h3>
  );
}

function sourceKind(
  source: ValueSource,
  describe: (source: ValueSource) => string,
): { kind: string; description: string } {
  if (source.group === 'run') {
    return { kind: 'Run', description: 'ID, start time, test flag, correlation ID' };
  }
  if (source.group === 'item') {
    return { kind: 'For each', description: 'The list item this run is for' };
  }
  const definition = nodeTypes.resolve(source.nodeType ?? 'trigger');
  return { kind: definition.label, description: describe(source) };
}

function SourceList({
  groups,
  type,
  openSource,
}: {
  groups: {
    item: readonly PickerSource[];
    trigger: readonly PickerSource[];
    steps: readonly PickerSource[];
    run: readonly PickerSource[];
  };
  type: SettingType;
  openSource: (id: string) => void;
}) {
  const scope = useValuePickerScope();
  const describe = (source: ValueSource) => {
    const node = scope?.draft.nodes.find((n) => n.id === source.nodeId);
    if (!node || !scope) return '';
    return nodeTypes.resolve(node.type).summary(node, scope.context) || '';
  };
  const section = (title: string, entries: readonly PickerSource[], empty?: string) =>
    entries.length === 0 && !empty ? null : (
      <section aria-label={title}>
        <Heading>{title}</Heading>
        {entries.length === 0 ? (
          <p className="px-2 pb-2 text-[12px] text-muted-foreground">{empty}</p>
        ) : (
          <ul className="flex flex-col">
            {entries.map(({ source, fits }) => {
              const { kind, description } = sourceKind(source, describe);
              return (
                <li key={source.id}>
                  <button
                    type="button"
                    data-picker-item=""
                    data-source-id={source.id}
                    onClick={() => openSource(source.id)}
                    className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <SourceIcon source={source} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-[13px]">{source.name}</span>
                      <span className="block truncate text-[11.5px] text-muted-foreground">
                        {description ? `${kind} · ${description}` : kind}
                      </span>
                    </span>
                    {source.group === 'steps' && source.nodeId ? (
                      <code className="flex-none font-mono text-[11px] text-muted-foreground">
                        {source.nodeId}
                      </code>
                    ) : null}
                    <span
                      className={cn(
                        'flex-none whitespace-nowrap rounded-full px-1.5 py-0.5 font-medium text-[11px]',
                        fits > 0 ? 'bg-success-bg text-success' : 'bg-muted text-muted-foreground',
                      )}
                    >
                      {fitCountLabel(fits, type)}
                    </span>
                    <ChevronRight
                      aria-hidden="true"
                      className="size-4 flex-none text-muted-foreground"
                    />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    );
  return (
    <>
      {section('Each item', groups.item)}
      {section(scope?.eventOnly ? 'Event' : 'Trigger', groups.trigger)}
      {scope?.eventOnly
        ? null
        : section('Earlier steps', groups.steps, 'No steps run before this one.')}
      {section('This run', groups.run)}
    </>
  );
}

function FieldRow({
  source,
  field,
  type,
  selectable,
  tone,
  pick,
  prefixSource,
}: {
  source: ValueSource;
  field: ValueField;
  type: SettingType;
  selectable: boolean;
  tone: 'fits' | 'neutral' | 'other';
  pick: (path: DataPath) => void;
  /** Search results show the source before the field. */
  prefixSource?: boolean;
}) {
  const scope = useValuePickerScope();
  const path = fieldPath(source, field);
  const sample = sampleText(scope?.catalog, source, field);
  const reason = selectable ? undefined : misfitReason(field.type, type);
  return (
    <li title={reason}>
      <button
        type="button"
        data-picker-item=""
        disabled={!selectable}
        aria-disabled={!selectable || undefined}
        onClick={() => pick(path)}
        className={cn(
          'flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring',
          tone === 'fits' && 'bg-success-bg/60 hover:bg-success-bg focus-visible:bg-success-bg',
          tone === 'neutral' && 'hover:bg-muted focus-visible:bg-muted',
          tone === 'other' && 'cursor-not-allowed opacity-60',
        )}
      >
        <TypeIcon
          type={field.type}
          className={tone === 'fits' ? 'text-success' : 'text-muted-foreground'}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px]">
            {prefixSource ? `${source.name} › ${field.label}` : field.label}
          </span>
          <span className="block truncate font-mono text-[11px] text-muted-foreground">
            {formatPath(path)}
          </span>
        </span>
        {sample ? (
          <span className="max-w-[110px] flex-none truncate font-mono text-[11px] text-muted-foreground">
            {sample}
          </span>
        ) : null}
        {reason ? <span className="sr-only">. {reason}.</span> : null}
      </button>
    </li>
  );
}

function SourceFields({
  source,
  type,
  label,
  pick,
  back,
}: {
  source: ValueSource;
  type: SettingType;
  label: string;
  pick: (path: DataPath) => void;
  back: () => void;
}) {
  const split = splitFields(source, type);
  const typeLabel = typeWord(type);
  const kind =
    source.group === 'run'
      ? 'Run'
      : source.group === 'item'
        ? 'For each'
        : nodeTypes.resolve(source.nodeType ?? 'trigger').label;
  const owner = source.group === 'steps' ? 'This step' : 'This source';
  const showUnknown = split.unknown.length > 0 || source.open.length > 0;
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2 px-1 pb-2">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7"
          aria-label="Back to all sources"
          data-picker-item=""
          onClick={back}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <SourceIcon source={source} />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-[13px]">{source.name}</p>
          <p className="truncate text-[11.5px] text-muted-foreground">
            {kind}
            {source.group === 'steps' && source.nodeId ? (
              <>
                {' · '}
                <code className="font-mono">{source.nodeId}</code>
              </>
            ) : null}
          </p>
        </div>
      </div>
      <section aria-label={`Fits ${label}`}>
        <Heading>
          Fits {label} · {typeLabel}
        </Heading>
        {split.fits.length === 0 ? (
          <p className="px-2 pb-2 text-[12px] text-muted-foreground">
            {owner} has no {typeLabel} fields.
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {split.fits.map((field) => (
              <FieldRow
                key={formatPath(fieldPath(source, field))}
                source={source}
                field={field}
                type={type}
                selectable
                tone="fits"
                pick={pick}
              />
            ))}
          </ul>
        )}
      </section>
      {showUnknown ? (
        <section aria-label="Unknown type">
          <Heading>Unknown type</Heading>
          <p className="px-2 pb-1 text-[11.5px] text-muted-foreground">
            The shape of these values isn’t declared. Check they hold a {typeLabel} before you use
            them.
          </p>
          {split.unknown.length > 0 ? (
            <ul className="flex flex-col gap-0.5">
              {split.unknown.map((field) => (
                <FieldRow
                  key={formatPath(fieldPath(source, field))}
                  source={source}
                  field={field}
                  type={type}
                  selectable
                  tone="neutral"
                  pick={pick}
                />
              ))}
            </ul>
          ) : null}
          {source.open.length > 0 ? <CustomPath source={source} pick={pick} /> : null}
        </section>
      ) : null}
      {split.other.length > 0 ? (
        <section aria-label="Other fields">
          <Heading>Other fields · can’t be used for a {typeLabel}</Heading>
          <ul className="flex flex-col gap-0.5">
            {split.other.map((field) => (
              <FieldRow
                key={formatPath(fieldPath(source, field))}
                source={source}
                field={field}
                type={type}
                selectable={false}
                tone="other"
                pick={pick}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/** Typing a path into an undeclared output, for example `body.amount` of an HTTP step. */
function CustomPath({ source, pick }: { source: ValueSource; pick: (path: DataPath) => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const prefix = source.open[0]?.join('.') ?? '';
  const example = prefix === '' ? 'amount' : `${prefix}.amount`;
  const submit = () => {
    const raw = text.trim();
    const parsed = parsePath(`x${raw.startsWith('[') ? '' : '.'}${raw}`);
    if (raw === '' || !parsed.ok) {
      setError(`Type a path such as ${example}.`);
      return;
    }
    pick(fieldPath(source, { segments: parsed.path.segments }));
  };
  return (
    <div className="flex flex-col gap-1 px-2 pt-1 pb-2">
      <div className="flex items-center gap-1.5">
        <Input
          data-picker-item=""
          aria-label={`Path in ${source.name}`}
          placeholder={example}
          value={text}
          spellCheck={false}
          className="h-7 font-mono text-[12px]"
          onChange={(event) => {
            setText(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7"
          data-picker-item=""
          onClick={submit}
        >
          Use
        </Button>
      </div>
      {error ? <p className="text-[11.5px] text-danger">{error}</p> : null}
    </div>
  );
}

function SearchResults({
  hits,
  type,
  pick,
}: {
  hits: ReturnType<typeof searchValues>;
  type: SettingType;
  pick: (path: DataPath) => void;
}) {
  if (hits.length === 0) {
    return <p className="px-2 py-3 text-[12.5px] text-muted-foreground">No values match.</p>;
  }
  return (
    <section aria-label="Search results">
      <Heading>Search results</Heading>
      <ul className="flex flex-col gap-0.5">
        {hits.map(({ source, field, fit }) => (
          <FieldRow
            key={`${source.id}:${formatPath(fieldPath(source, field))}`}
            source={source}
            field={field}
            type={type}
            selectable={fit !== 'no'}
            tone={fit === 'fits' ? 'fits' : fit === 'unknown' ? 'neutral' : 'other'}
            pick={pick}
            prefixSource
          />
        ))}
      </ul>
    </section>
  );
}
