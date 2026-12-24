'use client';

// Field table of the contract dialogs (prototype agents-pages §4, D-20, agents#17, D-119, D-221,
// D-308): column headings, then one row per field with name, a plain-language type (text formats
// are types of their own), description, "Required" and remove. A list says what it holds; a
// choice, or a list of choices, edits its options as chips; a group of fields, or a list of
// groups, has its own rows below it, indented, down to the nesting limit. "Add field" appends a
// row and focuses its name. Errors show under the row they belong to.

import {
  CONTRACT_FIELD_FORMAT_LABELS,
  CONTRACT_FIELD_FORMATS,
  CONTRACT_ITEM_TYPES,
  CONTRACT_LIMITS,
  type ContractFieldFormat,
  type ContractItemType,
} from '@weir/schemas';
import {
  Button,
  Checkbox,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@weir/ui';
import { Plus, Trash2, X } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  addOptions,
  FIELD_KIND_LABELS,
  FIELD_KINDS,
  type FieldKind,
  ITEM_KIND_LABELS,
  kindOf,
  patchForKind,
  removeOption,
  splitOptions,
} from '../../../../../lib/contracts/dialog-model';
import { type FieldRow, type FormErrors, hasChildRows } from '../../../../../lib/contracts/form';
import { FieldError } from './field-error';

/** Name, type, description, required, remove: the same columns for headings and rows. */
const COLUMNS =
  'sm:grid sm:grid-cols-[minmax(0,150px)_150px_minmax(0,1fr)_68px_28px] sm:items-start sm:gap-2';

export function FieldBuilder({
  idPrefix,
  rows,
  errors,
  focusKey,
  onChange,
  onAdd,
  onRemove,
}: {
  idPrefix: string;
  rows: FieldRow[];
  errors: FormErrors;
  /** A row just added: its name input takes focus. */
  focusKey: string | null;
  onChange: (key: string, patch: Partial<FieldRow>) => void;
  /** Adds a row at the top level (`null`) or inside the group row `parent`. */
  onAdd: (parent: string | null) => void;
  onRemove: (key: string) => void;
}) {
  const nameInputs = useRef(new Map<string, HTMLInputElement>());
  useEffect(() => {
    if (focusKey) nameInputs.current.get(focusKey)?.focus();
  }, [focusKey]);

  const renderRow = (row: FieldRow, index: number, depth: number): ReactNode => {
    const nameError = errors[`fields.${row.key}.name`];
    const optionsError = errors[`fields.${row.key}.options`];
    const descriptionError = errors[`fields.${row.key}.description`];
    const errorId = `${idPrefix}-${row.key}-error`;
    const rowErrors = [nameError, optionsError, descriptionError].filter(
      (message): message is string => Boolean(message),
    );
    const requiredId = `${idPrefix}-${row.key}-required`;
    const nested = hasChildRows(row);
    const canNest = depth < CONTRACT_LIMITS.nestingMax;
    const label = row.name.trim() || 'this field';
    const isList = row.type === 'list';
    const hasOptions = row.type === 'enum' || (isList && row.itemType === 'enum');
    const listOfText = isList && row.itemType === 'string';
    return (
      <li
        key={row.key}
        {...(depth === 0 ? { 'data-field-row': index } : { 'data-nested-field-row': index })}
        className="flex flex-col gap-1.5 px-3 py-2.5"
      >
        <div className={`flex flex-wrap items-center gap-2 ${COLUMNS}`}>
          <Input
            ref={(element) => {
              if (element) nameInputs.current.set(row.key, element);
              else nameInputs.current.delete(row.key);
            }}
            aria-label="Field name"
            placeholder="fieldName"
            className="h-8 w-full font-mono text-[13px]"
            value={row.name}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onChange(row.key, { name: e.target.value })}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? errorId : undefined}
          />
          <Select
            value={kindOf(row)}
            onValueChange={(value) => onChange(row.key, patchForKind(value as FieldKind))}
          >
            <SelectTrigger aria-label="Type" size="sm" className="w-[150px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FIELD_KINDS.map((kind) => (
                <SelectItem key={kind} value={kind}>
                  {FIELD_KIND_LABELS[kind]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            aria-label="Description"
            placeholder="What it is, for the agent"
            className="h-8 basis-full text-[13px] sm:basis-auto"
            value={row.description}
            maxLength={300}
            onChange={(e) => onChange(row.key, { description: e.target.value })}
            aria-invalid={descriptionError ? true : undefined}
            aria-describedby={descriptionError ? errorId : undefined}
          />
          <div className="flex min-h-8 flex-1 items-center gap-1.5 sm:flex-none sm:justify-center">
            <Checkbox
              id={requiredId}
              checked={row.required}
              onCheckedChange={(checked) => onChange(row.key, { required: checked === true })}
            />
            <Label htmlFor={requiredId} className="cursor-pointer font-normal text-xs sm:sr-only">
              Required
            </Label>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="mt-1"
            aria-label={`Remove ${label}`}
            onClick={() => onRemove(row.key)}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
        {isList || hasOptions ? (
          <div className="flex flex-wrap items-start gap-2 sm:pl-[158px]">
            {isList ? (
              <Select
                value={row.itemType}
                onValueChange={(value) =>
                  onChange(row.key, { itemType: value as ContractItemType | 'any' })
                }
              >
                <SelectTrigger aria-label="List items" size="sm" className="w-[150px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">{ITEM_KIND_LABELS.any}</SelectItem>
                  {CONTRACT_ITEM_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {ITEM_KIND_LABELS[type]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            {listOfText ? (
              <Select
                value={row.format}
                onValueChange={(value) =>
                  onChange(row.key, { format: value as ContractFieldFormat | 'none' })
                }
              >
                <SelectTrigger aria-label="Item format" size="sm" className="w-[150px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Any text</SelectItem>
                  {CONTRACT_FIELD_FORMATS.map((format) => (
                    <SelectItem key={format} value={format}>
                      {CONTRACT_FIELD_FORMAT_LABELS[format]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}
            {hasOptions ? (
              <OptionChips
                options={row.options}
                label={isList ? 'Item options' : 'Options'}
                invalid={Boolean(optionsError)}
                describedBy={optionsError ? errorId : undefined}
                onChange={(options) => onChange(row.key, { options })}
              />
            ) : null}
          </div>
        ) : null}
        <FieldError id={errorId} message={rowErrors.join(' ') || undefined} />
        {nested ? (
          <div className="mt-1 ml-1 flex flex-col gap-1 border-l-2 pl-2 sm:ml-2">
            {canNest ? (
              <>
                {row.children.length > 0 ? (
                  <ul aria-label={`Fields of ${label}`} className="flex flex-col">
                    {row.children.map((child, childIndex) =>
                      renderRow(child, childIndex, depth + 1),
                    )}
                  </ul>
                ) : (
                  <p className="px-3 text-muted-foreground text-xs">
                    No fields yet, so it takes any keys.
                  </p>
                )}
                <div className="px-3">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    aria-label={`Add field to ${label}`}
                    onClick={() => onAdd(row.key)}
                  >
                    <Plus aria-hidden="true" />
                    Add field
                  </Button>
                </div>
              </>
            ) : (
              <p className="px-3 text-muted-foreground text-xs">
                Fields go {CONTRACT_LIMITS.nestingMax} levels deep at most, so this one takes any
                keys.
              </p>
            )}
          </div>
        ) : null}
      </li>
    );
  };

  const listError = errors.fields;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <FieldError id={`${idPrefix}-fields-error`} message={listError} />
      <fieldset
        aria-labelledby={`${idPrefix}-fields`}
        aria-describedby={listError ? `${idPrefix}-fields-error` : undefined}
        className="m-0 min-w-0 overflow-hidden rounded-[10px] border p-0"
      >
        <div
          aria-hidden="true"
          className={`hidden bg-muted px-3 py-1.5 font-medium text-muted-foreground text-xs ${COLUMNS}`}
        >
          <span>Name</span>
          <span>Type</span>
          <span>Description</span>
          <span className="text-center">Required</span>
          <span />
        </div>
        <ul className="flex flex-col divide-y">
          {rows.map((row, index) => renderRow(row, index, 0))}
        </ul>
        <div className="border-t px-1.5 py-1">
          <Button type="button" variant="ghost" size="sm" onClick={() => onAdd(null)}>
            <Plus aria-hidden="true" />
            Add field
          </Button>
        </div>
      </fieldset>
    </div>
  );
}

/** A choice's options as removable chips, with an input that adds on Enter, comma or leaving it. */
function OptionChips({
  options,
  label,
  invalid,
  describedBy,
  onChange,
}: {
  options: string;
  label: string;
  invalid: boolean;
  describedBy: string | undefined;
  onChange: (options: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const list = splitOptions(options);
  const commit = () => {
    if (draft.trim() === '') return;
    onChange(addOptions(options, draft));
    setDraft('');
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Backspace' && draft === '' && list.length > 0) {
      onChange(removeOption(options, list.at(-1) ?? ''));
    }
  };
  return (
    <ul aria-label={label} className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
      {list.map((option) => (
        <li
          key={option}
          className="inline-flex h-7 items-center gap-1 rounded-full bg-muted pr-1 pl-2.5 text-[13px]"
        >
          {option}
          <button
            type="button"
            aria-label={`Remove ${option}`}
            className="inline-flex size-5 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onChange(removeOption(options, option))}
          >
            <X aria-hidden="true" className="size-3" />
          </button>
        </li>
      ))}
      <li className="min-w-[140px] flex-1">
        <Input
          aria-label={label}
          placeholder={list.length > 0 ? 'Add another' : 'Type an option, press Enter'}
          className="h-7 text-[13px]"
          value={draft}
          autoComplete="off"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={commit}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={describedBy}
        />
      </li>
    </ul>
  );
}
