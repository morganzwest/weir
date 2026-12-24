'use client';

// Building blocks of the inspector forms (T5.3, D-150): `useStepForm` binds a react-hook-form form
// to a step's cfg (validated with the publish schema, written to the builder store on every change,
// reset when the cfg changes from outside such as undo) and the labelled field controls.

import type { NodeType } from '@weir/schemas';
import {
  Button,
  cn,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@weir/ui';
import { ChevronRight, Plus, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import {
  type Control,
  Controller,
  type FieldErrors,
  type FieldValues,
  type Path,
  type Resolver,
  type UseFormReturn,
  useFieldArray,
  useForm,
} from 'react-hook-form';
import {
  cfgFromForm,
  formFromCfg,
  type StepForms,
  stepFieldErrors,
} from '../../../../../../lib/flow-builder/inspector-forms';
import type { InspectorProps } from '../../../../../../lib/flow-builder/registry';
import { INLINE_AFTER, INLINE_FIELD, INLINE_LABEL } from './inline-field';
import { TemplateInput } from './template-field';

/**
 * A form over one step's cfg. `selects` are fields whose edits are their own undo entry; text
 * fields coalesce into one entry per burst (build-pages §3.5).
 */
export function useStepForm<T extends NodeType>(
  type: T,
  { node, onChange }: InspectorProps,
  selects: readonly string[] = [],
): [UseFormReturn<StepForms[T]>, (values: StepForms[T], name?: string) => void] {
  const nodeRef = useRef(node);
  nodeRef.current = node;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const lastCfg = useRef(JSON.stringify(node.cfg));

  const resolver: Resolver<StepForms[T]> = async (values) => {
    const messages = stepFieldErrors(type, cfgFromForm(type, values, nodeRef.current.cfg));
    const errors = Object.fromEntries(
      Object.entries(messages).map(([field, message]) => [field, { type: 'validate', message }]),
    ) as FieldErrors<StepForms[T]>;
    return Object.keys(errors).length === 0 ? { values, errors: {} } : { values: {}, errors };
  };

  const form = useForm<StepForms[T]>({
    defaultValues: formFromCfg(type, node.cfg) as never,
    mode: 'onChange',
    resolver,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: `selects` is a constant per type.
  useEffect(() => {
    const subscription = form.watch((values, { name }) => {
      if (!name) return;
      const cfg = cfgFromForm(type, values as StepForms[T], nodeRef.current.cfg);
      const json = JSON.stringify(cfg);
      if (json === lastCfg.current) return;
      lastCfg.current = json;
      const field = name.split('.')[0] as string;
      onChangeRef.current({ cfg }, selects.includes(field) ? undefined : field);
    });
    return () => subscription.unsubscribe();
  }, [form, type]);

  // A change from outside the form (undo, redo, reload) replaces the values.
  useEffect(() => {
    const json = JSON.stringify(node.cfg);
    if (json === lastCfg.current) return;
    lastCfg.current = json;
    form.reset(formFromCfg(type, node.cfg) as never);
  }, [node.cfg, form, type]);

  /** Replaces every value at once (one undo entry), optionally renaming the step. */
  const replace = (values: StepForms[T], name?: string) => {
    const cfg = cfgFromForm(type, values, nodeRef.current.cfg);
    lastCfg.current = JSON.stringify(cfg);
    form.reset(values as never);
    onChangeRef.current(name === undefined ? { cfg } : { cfg, name });
  };

  return [form, replace];
}

const errorOf = (form: UseFormReturn<FieldValues>, name: string): string | undefined => {
  const error = (form.formState.errors as Record<string, { message?: unknown } | undefined>)[name];
  return typeof error?.message === 'string' ? error.message : undefined;
};

/** A labelled field with an optional hint and its error, wired for screen readers. */
export function Field({
  id,
  label,
  hint,
  error,
  children,
  stacked = false,
}: {
  id: string;
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  children: ReactNode;
  /** Keep the label above the value at any width (wide editors such as code). */
  stacked?: boolean;
}) {
  // When the inspector is at least 440 px wide (it is a size container), the label sits beside
  // its value; narrower, it sits above it (D-311).
  return (
    <div className={stacked ? 'flex min-w-0 flex-col gap-1.5' : INLINE_FIELD}>
      {/* The inspector's label size is set here, not on the shared Label. */}
      <Label htmlFor={id} className={`text-[13px] ${stacked ? '' : INLINE_LABEL}`}>
        {label}
      </Label>
      {children}
      {hint ? (
        <div
          id={`${id}-hint`}
          className={`text-[12px] text-muted-foreground leading-[1.45] ${stacked ? '' : INLINE_AFTER}`}
        >
          {hint}
        </div>
      ) : null}
      {error ? (
        <p
          id={`${id}-error`}
          className={`text-[12px] text-danger leading-[1.45] ${stacked ? '' : INLINE_AFTER}`}
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * A titled group of fields in an inspector form. The form's 12 px gap plus `mt-1.5` puts 18 px
 * between a section and what comes before it.
 */
export function FormSection({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3 not-first:mt-1.5">
      <h3
        id={id}
        className="font-semibold text-[11px] text-muted-foreground uppercase tracking-wide"
      >
        {title}
      </h3>
      {children}
    </section>
  );
}

/**
 * A collapsible "Advanced" group (per-step retries, keep from agent). Collapsed by default; opens
 * on its own when `needsOpen` turns true (a value is set or a field inside has an error). The
 * content stays mounted while collapsed, so the form keeps its fields registered.
 */
export function AdvancedSection({
  summary,
  needsOpen,
  children,
}: {
  /** Names what is inside, shown muted beside the heading. */
  summary: string;
  needsOpen: boolean;
  children: ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(needsOpen);
  useEffect(() => {
    if (needsOpen) setOpen(true);
  }, [needsOpen]);
  return (
    <section className="mt-1.5 flex min-w-0 flex-col gap-3 border-t pt-3">
      <h3 className="m-0">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
          className="-mx-1.5 flex w-[calc(100%+0.75rem)] items-center gap-1.5 rounded-md px-1.5 py-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight
            aria-hidden="true"
            className={cn(
              'size-3.5 flex-none text-muted-foreground transition-transform motion-reduce:transition-none',
              open && 'rotate-90',
            )}
          />
          <span className="font-semibold text-[11px] text-muted-foreground uppercase tracking-wide">
            Advanced
          </span>
          <span className="ml-auto truncate text-[12px] text-muted-foreground">{summary}</span>
        </button>
      </h3>
      <div id={id} hidden={!open} className="flex min-w-0 flex-col gap-3">
        {children}
      </div>
    </section>
  );
}

export const describedBy = (id: string, hint: unknown, error: unknown) =>
  [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;

interface BaseProps<V extends FieldValues> {
  form: UseFormReturn<V>;
  name: Path<V>;
  label: string;
  hint?: ReactNode;
}

export function TextField<V extends FieldValues>({
  form,
  name,
  label,
  hint,
  mono,
  placeholder,
  rows,
  type,
  list,
}: BaseProps<V> & {
  mono?: boolean;
  placeholder?: string;
  rows?: number;
  type?: 'text' | 'number';
  list?: string;
}) {
  const id = useId();
  const error = errorOf(form as never, name);
  const common = {
    id,
    placeholder,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy(id, hint, error),
    className: cn(mono && 'font-mono text-[12.5px]'),
    spellCheck: mono ? false : undefined,
    ...form.register(name),
  };
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      {rows ? (
        <Textarea rows={rows} {...common} />
      ) : (
        <Input
          type={type ?? 'text'}
          inputMode={type === 'number' ? 'numeric' : undefined}
          list={list}
          {...common}
        />
      )}
    </Field>
  );
}

export interface Option {
  value: string;
  label: ReactNode;
}

/** Radix values cannot be empty, so "none" is stored as '' and shown with this sentinel. */
const NONE = '__none__';

export function SelectField<V extends FieldValues>({
  form,
  name,
  label,
  hint,
  options,
  placeholder,
  noneLabel,
  onValueChange,
  mono,
}: BaseProps<V> & {
  options: readonly Option[];
  placeholder?: string;
  /** Offers "none" as an option, stored as ''. */
  noneLabel?: string;
  /** Replaces the default `field.onChange` (for selects that reset other fields). */
  onValueChange?: (value: string) => void;
  mono?: boolean;
}) {
  const id = useId();
  const error = errorOf(form as never, name);
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      <Controller
        control={form.control as Control<V>}
        name={name}
        render={({ field }) => {
          const value = typeof field.value === 'string' ? field.value : '';
          return (
            <Select
              value={value === '' ? (noneLabel ? NONE : '') : value}
              onValueChange={(next) => {
                const stored = next === NONE ? '' : next;
                if (onValueChange) onValueChange(stored);
                else field.onChange(stored);
              }}
            >
              <SelectTrigger
                id={id}
                ref={field.ref}
                onBlur={field.onBlur}
                aria-invalid={error ? true : undefined}
                aria-describedby={describedBy(id, hint, error)}
                className={cn('w-full', mono && 'font-mono text-[12.5px]')}
              >
                <SelectValue placeholder={placeholder} />
              </SelectTrigger>
              <SelectContent>
                {noneLabel ? <SelectItem value={NONE}>{noneLabel}</SelectItem> : null}
                {options.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          );
        }}
      />
    </Field>
  );
}

/** Rows of key and template value (http headers, record fields, emit data). */
export function KeyValueField<V extends FieldValues>({
  form,
  name,
  label,
  hint,
  keyLabel,
  addLabel,
  readOnly,
}: BaseProps<V> & { keyLabel: string; addLabel: string; readOnly: boolean }) {
  const id = useId();
  const { fields, append, remove } = useFieldArray({
    control: form.control as unknown as Control<FieldValues>,
    name: name as string,
  });
  const error = errorOf(form as never, name);
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-1.5"
      aria-describedby={describedBy(id, hint, error)}
    >
      <legend className="mb-1.5 font-medium text-[13px] leading-none">{label}</legend>
      {fields.map((row, index) => (
        // Key on top with its remove button, the value full width below: the inspector is narrow,
        // and a value chip side by side with the key would wrap over several lines.
        <div
          key={row.id}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1.5 rounded-md border p-1.5"
        >
          <Input
            aria-label={`${keyLabel} ${index + 1}`}
            placeholder={keyLabel}
            className="font-mono text-[12.5px]"
            spellCheck={false}
            {...form.register(`${name}.${index}.key` as Path<V>)}
          />
          <KeyValueValue form={form} name={name} index={index} className="col-span-2 row-start-2" />
          {readOnly ? null : (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8 flex-none"
              aria-label={`Remove ${keyLabel.toLowerCase()} ${index + 1}`}
              onClick={() => remove(index)}
            >
              <X aria-hidden="true" />
            </Button>
          )}
        </div>
      ))}
      {readOnly ? null : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => append({ key: '', value: '' })}
        >
          <Plus aria-hidden="true" />
          {addLabel}
        </Button>
      )}
      {hint ? (
        <div id={`${id}-hint`} className="text-[12px] text-muted-foreground leading-[1.45]">
          {hint}
        </div>
      ) : null}
      {error ? (
        <p id={`${id}-error`} className="text-[12px] text-danger leading-[1.45]">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

/** The value of one key/value row: a template field typed by its key (D-153). */
function KeyValueValue<V extends FieldValues>({
  form,
  name,
  index,
  className,
}: {
  form: UseFormReturn<V>;
  name: Path<V>;
  index: number;
  className?: string;
}) {
  const id = useId();
  const key = form.watch(`${name}.${index}.key` as Path<V>);
  const rowKey = typeof key === 'string' ? key.trim() : '';
  return (
    <div className={cn('min-w-0 flex-1', className)}>
      <span id={`${id}-label`} className="sr-only">
        Value {index + 1}
      </span>
      <Controller
        control={form.control as Control<V>}
        name={`${name}.${index}.value` as Path<V>}
        render={({ field }) => (
          <TemplateInput
            id={id}
            labelId={`${id}-label`}
            label={rowKey === '' ? `Value ${index + 1}` : rowKey}
            setting={`${name}.${rowKey}`}
            value={typeof field.value === 'string' ? field.value : ''}
            onChange={field.onChange}
            onBlur={field.onBlur}
            mono
            compact
            placeholder="Value"
          />
        )}
      />
    </div>
  );
}

/** `Retries for this step` (build-pages §3.5): blank inherits the flow default. */
export function RetriesField<V extends FieldValues>({
  form,
  flowDefault,
}: {
  form: UseFormReturn<V>;
  flowDefault: number;
}) {
  return (
    <TextField
      form={form}
      name={'retries' as Path<V>}
      label="Retries for this step"
      type="number"
      placeholder={`Flow default (${flowDefault})`}
    />
  );
}
