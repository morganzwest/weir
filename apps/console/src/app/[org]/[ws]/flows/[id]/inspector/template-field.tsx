'use client';

// A template setting as chips (T5.3, D-153). The stored value is the unchanged template text
// (`Hello {{ event.data.guestName }}`); each placeholder is shown as an atomic chip ("Trigger ›
// Data › Guest name") inside an editable field, so text and values mix. Clicking an empty or typed
// field, typing `{{` or the "Insert value" button opens the value picker; "{ }" edits the raw text.
// Broken references are struck through in red with a Replace button.

import {
  chipLabel,
  type DataPath,
  formatPath,
  ITEM_TEMPLATE_ROOTS,
  parseTemplate,
  placeholderFor,
  type SettingType,
  settingTypeOf,
  type TemplateRoot,
} from '@weir/schemas';
import {
  Alert,
  AlertDescription,
  Button,
  cn,
  fieldClasses,
  Input,
  Label,
  Textarea,
} from '@weir/ui';
import { Braces, CircleAlert, Variable } from 'lucide-react';
import {
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  type Control,
  Controller,
  type FieldValues,
  type Path,
  type UseFormReturn,
} from 'react-hook-form';
import { INLINE_AFTER, INLINE_FIELD, INLINE_LABEL } from './inline-field';
import { ValuePicker } from './value-picker';
import { useValuePickerScope } from './value-scope';

const CHIP_CLASS =
  'mx-px inline-flex select-none items-center rounded bg-agent-bg px-1 py-px align-baseline font-sans text-[12px] text-agent leading-tight data-[broken]:bg-danger-bg data-[broken]:text-danger data-[broken]:line-through';

function makeChip(path: DataPath, raw: string): HTMLSpanElement {
  const chip = document.createElement('span');
  chip.contentEditable = 'false';
  chip.dataset.template = raw;
  chip.dataset.path = formatPath(path);
  chip.className = CHIP_CLASS;
  chip.textContent = chipLabel(path);
  return chip;
}

/** Fills the editor with text and chips for `value` (text only when it cannot be read). */
function render(el: HTMLElement, value: string, roots?: readonly TemplateRoot[]) {
  el.replaceChildren();
  const parsed = value.includes('{{') ? parseTemplate(value, roots) : null;
  if (!parsed?.ok) {
    if (value !== '') el.append(document.createTextNode(value));
    return;
  }
  let offset = 0;
  for (const part of parsed.template.parts) {
    if (part.kind === 'text') {
      el.append(document.createTextNode(part.text));
      offset += part.text.length;
    } else {
      // Keep the placeholder exactly as written, so rendering never rewrites the stored value.
      const end = value.indexOf('}}', value.indexOf('{{', offset)) + 2;
      el.append(makeChip(part.path, value.slice(offset, end)));
      offset = end;
    }
  }
}

/** Reads the editor back into template text. */
function serialize(el: HTMLElement, multiline: boolean): string {
  const walk = (node: Node): string => {
    let out = '';
    node.childNodes.forEach((child, index) => {
      if (child.nodeType === Node.TEXT_NODE) {
        out += child.textContent ?? '';
      } else if (child instanceof HTMLElement) {
        if (child.dataset.template) out += child.dataset.template;
        else if (child.tagName === 'BR') {
          // A trailing <br> only keeps an empty last line visible.
          if (index !== node.childNodes.length - 1) out += '\n';
        } else {
          const inner = walk(child);
          const block = child.tagName === 'DIV' || child.tagName === 'P';
          out += block && out !== '' && !out.endsWith('\n') ? `\n${inner}` : inner;
        }
      }
    });
    return out;
  };
  const text = walk(el).replaceAll(' ', ' ');
  return multiline ? text : text.replaceAll('\n', ' ');
}

/** The chip just before a collapsed caret, if any (Backspace deletes it whole). */
function chipBeforeCaret(el: HTMLElement): HTMLElement | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const { startContainer, startOffset } = selection.getRangeAt(0);
  if (!el.contains(startContainer)) return null;
  let before: Node | null = null;
  if (startContainer.nodeType === Node.TEXT_NODE) {
    if (startOffset > 0) return null;
    before = startContainer.previousSibling;
  } else {
    before = startContainer.childNodes[startOffset - 1] ?? null;
  }
  return before instanceof HTMLElement && before.dataset.template ? before : null;
}

export interface TemplateInputProps {
  id: string;
  labelId: string;
  /** The setting's label, for the picker ("for Amount"). */
  label: string;
  /** The setting's cfg key (`url`, `data.amount`), for its type and broken references. */
  setting: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  rows?: number | undefined;
  mono?: boolean | undefined;
  placeholder?: string | undefined;
  readOnly?: boolean | undefined;
  describedBy?: string | undefined;
  invalid?: boolean;
  /** Narrow rows (key/value) show only the Insert value button. */
  compact?: boolean;
}

export function TemplateInput({
  id,
  labelId,
  label,
  setting,
  value,
  onChange,
  onBlur,
  rows,
  mono,
  placeholder,
  readOnly: readOnlyProp,
  describedBy: described,
  invalid,
  compact,
}: TemplateInputProps) {
  const scope = useValuePickerScope();
  const readOnly = readOnlyProp ?? scope?.readOnly ?? false;
  const multiline = rows !== undefined && rows > 1;
  // D-247: a For each step's inputs may also read the list item.
  const item = scope?.node.type === 'foreach' && setting.startsWith('input.');
  const roots = item ? ITEM_TEMPLATE_ROOTS : undefined;
  const type: SettingType = scope ? settingTypeOf(scope.node, setting, scope.valueCtx) : 'text';
  const typed = type !== 'text' && type !== 'json';
  const problems = (scope?.problems ?? []).filter((p) => p.setting === setting);
  const brokenKey = problems.map((p) => `${p.path}\u0000${p.message}`).join('\u0001');

  const [raw, setRaw] = useState(false);
  const [open, setOpen] = useState(false);
  const editorRef = useRef<HTMLDivElement>(null);
  const rawRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const rangeRef = useRef<Range | null>(null);
  const emitted = useRef<string | null>(null);
  const replacing = useRef<string | null>(null);

  // A value from outside (load, undo, a pick that replaced it) rebuilds the chips.
  useLayoutEffect(() => {
    const el = editorRef.current;
    if (raw || !el) return;
    if (emitted.current === value && el.dataset.ready === '1') return;
    render(el, value, roots);
    el.dataset.ready = '1';
    emitted.current = value;
  }, [value, raw, roots]);

  // Broken chips are marked in place, so the caret is not disturbed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `brokenKey` summarises `problems`.
  useLayoutEffect(() => {
    const el = editorRef.current;
    if (!el) return;
    const byPath = new Map(problems.map((p) => [p.path, p.message]));
    for (const chip of el.querySelectorAll<HTMLElement>('[data-template]')) {
      const message = byPath.get(chip.dataset.path ?? '');
      if (message) {
        chip.dataset.broken = '';
        chip.title = message;
      } else {
        delete chip.dataset.broken;
        chip.removeAttribute('title');
      }
    }
  }, [brokenKey, value, raw]);

  /** A change made in the editor's DOM: the DOM already shows it. */
  const emit = (next: string) => {
    emitted.current = next;
    onChange(next);
  };
  /** A change made to the text: the chips are rebuilt from it. */
  const replaceValue = (next: string) => {
    emitted.current = null;
    onChange(next);
  };

  const saveRange = () => {
    const el = editorRef.current;
    const selection = window.getSelection();
    if (!el || !selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (el.contains(range.startContainer)) rangeRef.current = range.cloneRange();
  };

  const openPicker = () => {
    if (readOnly || !scope) return;
    saveRange();
    setOpen(true);
  };

  const insert = (path: DataPath) => {
    const placeholder = placeholderFor(path);
    const target = replacing.current;
    replacing.current = null;
    if (target !== null) {
      // Replace every use of the broken path in this setting.
      const parsed = parseTemplate(value, roots);
      if (parsed.ok) {
        replaceValue(
          parsed.template.parts
            .map((part) =>
              part.kind === 'text'
                ? part.text
                : formatPath(part.path) === target
                  ? placeholder
                  : placeholderFor(part.path),
            )
            .join(''),
        );
        return;
      }
    }
    if (typed) {
      // A typed setting holds one value: the pick replaces it.
      replaceValue(placeholder);
      return;
    }
    const el = editorRef.current;
    if (raw || !el) {
      replaceValue(`${value}${placeholder}`);
      return;
    }
    const saved = rangeRef.current;
    const range = document.createRange();
    if (saved && el.contains(saved.startContainer)) {
      range.setStart(saved.startContainer, saved.startOffset);
      range.setEnd(saved.endContainer, saved.endOffset);
      range.deleteContents();
    } else {
      range.selectNodeContents(el);
      range.collapse(false);
    }
    const chip = makeChip(path, placeholder);
    range.insertNode(chip);
    range.setStartAfter(chip);
    range.collapse(true);
    rangeRef.current = range.cloneRange();
    emit(serialize(el, multiline));
  };

  const returnFocus = () => {
    if (raw) {
      rawRef.current?.focus();
      return;
    }
    const el = editorRef.current;
    if (!el) return;
    el.focus();
    const saved = rangeRef.current;
    const selection = window.getSelection();
    if (saved && selection && el.contains(saved.startContainer)) {
      selection.removeAllRanges();
      selection.addRange(saved);
    }
  };

  const onInput = (event: FormEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const native = event.nativeEvent as InputEvent;
    let wantsPicker = false;
    // Typing "{{" opens the picker in place of the braces (a paste or fill never does).
    if (native.inputType === 'insertText' && native.data === '{') {
      const selection = window.getSelection();
      const node = selection?.anchorNode;
      const offset = selection?.anchorOffset ?? 0;
      if (node?.nodeType === Node.TEXT_NODE && offset >= 2) {
        const text = node.textContent ?? '';
        if (text.slice(offset - 2, offset) === '{{') {
          node.textContent = text.slice(0, offset - 2) + text.slice(offset);
          const range = document.createRange();
          range.setStart(node, offset - 2);
          range.collapse(true);
          selection?.removeAllRanges();
          selection?.addRange(range);
          wantsPicker = true;
        }
      }
    }
    emit(serialize(el, multiline));
    if (wantsPicker && scope) openPicker();
    else saveRange();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    if (event.key === 'Enter' && !multiline) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Backspace') {
      const chip = chipBeforeCaret(el);
      if (chip) {
        event.preventDefault();
        chip.remove();
        emit(serialize(el, multiline));
      }
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    const clean = multiline ? text : text.replace(/\r?\n/g, ' ');
    // insertText keeps the browser's undo stack; it is still the only way to do that.
    document.execCommand('insertText', false, clean);
  };

  const onBlurEditor = () => {
    const el = editorRef.current;
    // Placeholders typed or pasted as text become chips once the field is left.
    if (
      el &&
      !open &&
      Array.from(el.childNodes).some(
        (n) => n.nodeType === Node.TEXT_NODE && n.textContent?.includes('{{'),
      )
    ) {
      render(el, value, roots);
      emitted.current = value;
    }
    onBlur?.();
  };

  const empty = value === '';
  const editable = !readOnly;

  const field = raw ? (
    multiline ? (
      <Textarea
        ref={rawRef}
        id={id}
        rows={rows}
        value={value}
        readOnly={readOnly}
        aria-labelledby={labelId}
        aria-describedby={described}
        aria-invalid={invalid || undefined}
        spellCheck={false}
        className="font-mono text-[12.5px]"
        onChange={(event) => emit(event.target.value)}
        onBlur={onBlur}
      />
    ) : (
      <Input
        ref={rawRef}
        id={id}
        value={value}
        readOnly={readOnly}
        aria-labelledby={labelId}
        aria-describedby={described}
        aria-invalid={invalid || undefined}
        spellCheck={false}
        className="font-mono text-[12.5px]"
        onChange={(event) => emit(event.target.value)}
        onBlur={onBlur}
      />
    )
  ) : (
    // biome-ignore lint/a11y/useSemanticElements: a contenteditable textbox is needed for chips.
    <div
      ref={editorRef}
      id={id}
      role="textbox"
      tabIndex={0}
      contentEditable={editable}
      suppressContentEditableWarning
      aria-multiline={multiline || undefined}
      aria-labelledby={labelId}
      aria-describedby={described}
      aria-invalid={invalid || undefined}
      aria-readonly={readOnly || undefined}
      aria-placeholder={placeholder}
      data-placeholder={placeholder}
      spellCheck={mono ? false : undefined}
      className={cn(
        fieldClasses,
        'min-h-9 whitespace-pre-wrap break-words py-1.5 leading-6',
        mono && 'font-mono text-[12.5px]',
        empty &&
          'before:pointer-events-none before:text-muted-foreground before:content-[attr(data-placeholder)]',
      )}
      style={multiline ? { minHeight: `${(rows ?? 3) * 1.5 + 0.75}rem` } : undefined}
      onInput={onInput}
      onKeyDown={onKeyDown}
      onKeyUp={saveRange}
      onMouseUp={saveRange}
      onPaste={onPaste}
      onBlur={onBlurEditor}
      onClick={() => {
        // An empty or typed field opens the picker; text keeps the caret where it was clicked.
        if (empty || typed) openPicker();
      }}
    />
  );

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <ValuePicker
        open={open}
        onOpenChange={(next) => {
          if (!next) replacing.current = null;
          setOpen(next);
        }}
        label={label}
        type={type}
        item={item}
        onPick={insert}
        anchorRef={wrapRef}
        onReturnFocus={returnFocus}
      >
        <div ref={wrapRef} className="flex min-w-0 items-start gap-0.5">
          <div className="min-w-0 flex-1">{field}</div>
          {readOnly || !scope ? null : (
            <div className="flex flex-none gap-0.5 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 text-muted-foreground"
                aria-label="Insert a value"
                aria-describedby={labelId}
                title="Insert a value"
                onMouseDown={(event) => event.preventDefault()}
                onClick={openPicker}
              >
                <Variable aria-hidden="true" />
              </Button>
              {compact ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className={cn('size-7 text-muted-foreground', raw && 'bg-muted text-foreground')}
                  aria-label="Edit as text"
                  aria-describedby={labelId}
                  aria-pressed={raw}
                  title="Edit as text"
                  onClick={() => setRaw((r) => !r)}
                >
                  <Braces aria-hidden="true" />
                </Button>
              )}
            </div>
          )}
        </div>
      </ValuePicker>
      {problems.length > 0 ? (
        <ul className="flex flex-col gap-1" aria-label="Missing values">
          {problems.map((problem) => {
            const parsed = parseTemplate(`{{ ${problem.path} }}`, roots);
            const path = parsed.ok ? parsed.template.parts[0] : undefined;
            const text = path?.kind === 'path' ? chipLabel(path.path) : problem.path;
            return (
              <li key={problem.path} className="flex items-center gap-2 text-[12px]">
                <span className="min-w-0 flex-1 truncate rounded bg-danger-bg px-1 text-danger line-through">
                  {text}
                </span>
                <span className="sr-only">{problem.message}</span>
                {readOnly ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7"
                    aria-label={`Replace ${text}`}
                    title={problem.message}
                    onClick={() => {
                      replacing.current = problem.path;
                      saveRange();
                      setOpen(true);
                    }}
                  >
                    Replace
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

const describedBy = (id: string, hint: unknown, error: unknown) =>
  [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(' ') || undefined;

/** A labelled template setting bound to a step form (hint and error as other fields). */
export function TemplateField<V extends FieldValues>({
  form,
  name,
  label,
  setting,
  hint,
  rows,
  mono,
  placeholder,
}: {
  form: UseFormReturn<V>;
  name: Path<V>;
  label: string;
  /** The cfg key, when it differs from the form field name. */
  setting?: string;
  hint?: ReactNode;
  rows?: number;
  mono?: boolean;
  placeholder?: string;
}) {
  const id = useId();
  const labelId = `${id}-label`;
  const errors = form.formState.errors as Record<string, { message?: unknown } | undefined>;
  const message = errors[name]?.message;
  const error = typeof message === 'string' ? message : undefined;
  // A one-line template sits beside its label in a wide inspector, like other fields (D-311);
  // a multi-line one keeps the full width.
  const inline = rows === undefined || rows <= 1;
  return (
    <div className={inline ? INLINE_FIELD : 'flex min-w-0 flex-col gap-1.5'}>
      <Label id={labelId} className={inline ? INLINE_LABEL : undefined}>
        {label}
      </Label>
      <Controller
        control={form.control as Control<V>}
        name={name}
        render={({ field }) => (
          <TemplateInput
            id={id}
            labelId={labelId}
            label={label}
            setting={setting ?? name}
            value={typeof field.value === 'string' ? field.value : ''}
            onChange={field.onChange}
            onBlur={field.onBlur}
            mono={mono}
            placeholder={placeholder}
            describedBy={describedBy(id, hint, error)}
            invalid={Boolean(error)}
            rows={rows}
          />
        )}
      />
      {hint ? (
        <div
          id={`${id}-hint`}
          className={`text-[12px] text-muted-foreground ${inline ? INLINE_AFTER : ''}`}
        >
          {hint}
        </div>
      ) : null}
      {error ? (
        <p id={`${id}-error`} className={`text-[12px] text-danger ${inline ? INLINE_AFTER : ''}`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * "2 values are missing. They came from Refund agent, which was deleted." One alert per deleted
 * step this step reads (D-153); each broken chip has its own Replace button.
 */
export function MissingValuesAlert() {
  const scope = useValuePickerScope();
  if (!scope) return null;
  const byStep = new Map<string, number>();
  for (const problem of scope.problems) {
    if (problem.code !== 'template_step_missing' || !problem.stepName) continue;
    byStep.set(problem.stepName, (byStep.get(problem.stepName) ?? 0) + 1);
  }
  if (byStep.size === 0) return null;
  return (
    <>
      {[...byStep].map(([step, count]) => (
        <Alert key={step} variant="danger">
          <CircleAlert aria-hidden="true" />
          <AlertDescription>
            <span>
              {count === 1
                ? `1 value is missing. It came from ${step}, which was deleted. Pick another value or undo the delete.`
                : `${count} values are missing. They came from ${step}, which was deleted. Pick other values or undo the delete.`}
            </span>
          </AlertDescription>
        </Alert>
      ))}
    </>
  );
}
