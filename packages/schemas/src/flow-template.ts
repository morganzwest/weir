// Templates (SPEC §6.3, D-97): text with `{{ path }}` placeholders, for example
// `{{ event.data.reservationId }}`, `{{ steps["Compose reply"].text }}`, `{{ run.correlationId }}`.
// Placeholders hold a single path; there are no operators, calls or filters, and nothing is
// ever passed to `eval` or `Function`. A missing path renders as null and adds a warning.

import { z } from 'zod';
import {
  type DataPath,
  formatPath,
  lookupPath,
  readPath,
  type TemplateContext,
  type TemplateRoot,
  templatePathProblem,
} from './flow-path';

export const TEMPLATE_LIMITS = { maxLength: 20_000, maxPlaceholders: 200 } as const;

export type TemplatePart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'path'; readonly path: DataPath };

export interface ParsedTemplate {
  readonly source: string;
  readonly parts: readonly TemplatePart[];
}

export type TemplateParse =
  | { readonly ok: true; readonly template: ParsedTemplate }
  | { readonly ok: false; readonly detail: string };

/** A warning raised while rendering. It names the path only, never a value (no PII). */
export interface TemplateWarning {
  readonly code: 'missing_path';
  readonly path: string;
  readonly message: string;
}

export const missingPathMessage = (path: string) => `${path} was not found; used null instead.`;

/**
 * Parses a template. Every `{{` opens a placeholder that must hold one path and close with
 * `}}`; there is no escape for a literal `{{` (D-97).
 */
export function parseTemplate(source: string, roots?: readonly TemplateRoot[]): TemplateParse {
  if (source.length > TEMPLATE_LIMITS.maxLength) {
    return {
      ok: false,
      detail: `a template can be at most ${TEMPLATE_LIMITS.maxLength} characters`,
    };
  }
  const parts: TemplatePart[] = [];
  let placeholders = 0;
  let index = 0;
  while (index < source.length) {
    const open = source.indexOf('{{', index);
    if (open === -1) {
      parts.push({ kind: 'text', text: source.slice(index) });
      break;
    }
    if (open > index) parts.push({ kind: 'text', text: source.slice(index, open) });
    const placeholder = readPlaceholder(source, open, roots);
    if (!placeholder.ok) return placeholder;
    placeholders += 1;
    if (placeholders > TEMPLATE_LIMITS.maxPlaceholders) {
      return {
        ok: false,
        detail: `a template can have at most ${TEMPLATE_LIMITS.maxPlaceholders} placeholders`,
      };
    }
    parts.push({ kind: 'path', path: placeholder.path });
    index = placeholder.end;
  }
  return { ok: true, template: { source, parts } };
}

const skipWhitespace = (src: string, index: number): number => {
  let i = index;
  while (i < src.length && /\s/.test(src[i] as string)) i += 1;
  return i;
};

/**
 * Reads one `{{ path }}` placeholder whose `{{` is at `open`. The path is read token by token,
 * so a `}}` inside a quoted step name does not end the placeholder.
 */
export function readPlaceholder(
  source: string,
  open: number,
  roots?: readonly TemplateRoot[],
):
  | { readonly ok: true; readonly path: DataPath; readonly end: number }
  | { readonly ok: false; readonly detail: string } {
  const notClosed = { ok: false, detail: `"{{" at character ${open + 1} is not closed` } as const;
  const nextClose = source.indexOf('}}', open + 2);
  const snippet = `{{ ${source.slice(open + 2, nextClose === -1 ? undefined : nextClose).trim()} }}`;
  const start = skipWhitespace(source, open + 2);
  if (source.startsWith('}}', start)) {
    return { ok: false, detail: `empty {{ }} at character ${open + 1}` };
  }
  const read = readPath(source, start);
  if (!read.ok)
    return nextClose === -1 ? notClosed : { ok: false, detail: `${read.detail} in ${snippet}` };
  const close = skipWhitespace(source, read.end);
  if (!source.startsWith('}}', close)) {
    if (source.indexOf('}}', read.end) === -1) return notClosed;
    return {
      ok: false,
      detail: `${snippet} must hold a single path, such as event.data.reservationId`,
    };
  }
  const problem = templatePathProblem(read.path, roots);
  if (problem) return { ok: false, detail: `${problem} in ${snippet}` };
  return { ok: true, path: read.path, end: close + 2 };
}

/** True when the string contains at least one placeholder opener. */
export const hasPlaceholder = (source: string): boolean => source.includes('{{');

/** The paths a template reads, in order (duplicates kept). Throws on an unreadable template. */
export function templatePaths(source: string, roots?: readonly TemplateRoot[]): DataPath[] {
  const parsed = parseTemplate(source, roots);
  if (!parsed.ok) throw new TypeError(`Template can't be read: ${parsed.detail}`);
  return parsed.template.parts.flatMap((part) => (part.kind === 'path' ? [part.path] : []));
}

/**
 * How interpolated values are written into surrounding text:
 * - `text`: strings as they are, numbers and booleans in JSON form, null as empty, objects as JSON;
 * - `json`: as `text`, but strings are JSON-escaped so a value can never close a JSON string;
 * - `url`: as `text`, then percent-encoded so a value can never change the URL's structure. A value
 *   that is exactly `.` or `..` throws `TemplateValueError` instead: percent-encoding leaves dots
 *   alone, and URL parsing would resolve it as a dot segment (`%2E` is resolved the same way), D-113.
 */
export type TemplateEncoding = 'text' | 'json' | 'url';

/**
 * A value that cannot be written into the template safely. The message names the path, never the
 * value, so it can be shown in step errors (D-97, D-113).
 */
export class TemplateValueError extends Error {
  readonly code = 'dot_segment';
  readonly path: string;
  constructor(path: string) {
    super(`${path} is a dot segment, which would change the URL's path.`);
    this.name = 'TemplateValueError';
    this.path = path;
  }
}

export interface RenderOptions {
  readonly encoding?: TemplateEncoding;
}

export interface RenderResult<T> {
  readonly value: T;
  readonly warnings: readonly TemplateWarning[];
}

function asText(value: unknown, encoding: TemplateEncoding): string {
  let text: string;
  if (value === null) text = '';
  else if (typeof value === 'string') {
    text = encoding === 'json' ? JSON.stringify(value).slice(1, -1) : value;
  } else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
  else text = JSON.stringify(value) ?? '';
  return encoding === 'url' ? encodeURIComponent(text) : text;
}

function toParsed(template: string | ParsedTemplate): ParsedTemplate {
  if (typeof template !== 'string') return template;
  const parsed = parseTemplate(template);
  if (!parsed.ok) throw new TypeError(`Template can't be read: ${parsed.detail}`);
  return parsed.template;
}

function resolveParts(
  parsed: ParsedTemplate,
  context: TemplateContext,
): { values: unknown[]; warnings: TemplateWarning[] } {
  const warnings: TemplateWarning[] = [];
  const seen = new Set<string>();
  const values: unknown[] = [];
  for (const part of parsed.parts) {
    if (part.kind === 'text') {
      values.push(part.text);
      continue;
    }
    const lookup = lookupPath(part.path, context);
    if (lookup.found) {
      values.push(lookup.value);
      continue;
    }
    values.push(null);
    const text = formatPath(part.path);
    if (!seen.has(text)) {
      seen.add(text);
      warnings.push({ code: 'missing_path', path: text, message: missingPathMessage(text) });
    }
  }
  return { values, warnings };
}

/**
 * Renders a template. A template that is exactly one placeholder (no text around it) returns the
 * value with its JSON type (object, number, null, ...); any other template returns a string.
 * Throws `TypeError` for an unreadable template: definitions are validated before they run.
 */
export function renderTemplate(
  template: string | ParsedTemplate,
  context: TemplateContext,
  options: RenderOptions = {},
): RenderResult<unknown> {
  const parsed = toParsed(template);
  const { values, warnings } = resolveParts(parsed, context);
  const [only] = parsed.parts;
  if (parsed.parts.length === 1 && only?.kind === 'path') return { value: values[0], warnings };
  return { value: joinParts(parsed, values, options.encoding ?? 'text'), warnings };
}

/** Renders a template and always returns a string (one placeholder is stringified as text). */
export function renderTemplateText(
  template: string | ParsedTemplate,
  context: TemplateContext,
  options: RenderOptions = {},
): RenderResult<string> {
  const parsed = toParsed(template);
  const { values, warnings } = resolveParts(parsed, context);
  return { value: joinParts(parsed, values, options.encoding ?? 'text'), warnings };
}

function joinParts(parsed: ParsedTemplate, values: unknown[], encoding: TemplateEncoding): string {
  let out = '';
  parsed.parts.forEach((part, i) => {
    if (part.kind === 'text') {
      out += part.text;
      return;
    }
    const text = asText(values[i], encoding);
    if (encoding === 'url' && (text === '.' || text === '..')) {
      throw new TemplateValueError(formatPath(part.path));
    }
    out += text;
  });
  return out;
}

/** Renders every template of a record (emit `data`, record `fields`, http `headers`). */
export function renderTemplateRecord(
  templates: Readonly<Record<string, string>>,
  context: TemplateContext,
): RenderResult<Record<string, unknown>> {
  const value: Record<string, unknown> = {};
  const warnings: TemplateWarning[] = [];
  const seen = new Set<string>();
  for (const [key, template] of Object.entries(templates)) {
    const rendered = renderTemplate(template, context);
    Object.defineProperty(value, key, {
      value: rendered.value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    for (const warning of rendered.warnings) {
      if (!seen.has(warning.path)) {
        seen.add(warning.path);
        warnings.push(warning);
      }
    }
  }
  return { value, warnings };
}

export interface TemplateSchemaOptions {
  /** Field label used in messages, for example "Record key". */
  readonly label: string;
  /** Message when the template is empty; omit to allow an empty template. */
  readonly required?: string;
  readonly max?: number;
  /** Roots the template may read; the default is `event`, `steps` and `run`. */
  readonly roots?: readonly TemplateRoot[];
}

/** zod string that must be a readable template (SPEC §6.3 `Template`). */
export function templateSchema(options: TemplateSchemaOptions) {
  const max = options.max ?? TEMPLATE_LIMITS.maxLength;
  return z
    .string()
    .max(max, `${options.label} must be at most ${max} characters`)
    .superRefine((value, ctx) => {
      if (value.trim() === '') {
        if (options.required) ctx.addIssue({ code: 'custom', message: options.required });
        return;
      }
      const parsed = parseTemplate(value, options.roots);
      if (!parsed.ok) {
        ctx.addIssue({
          code: 'custom',
          message: `${options.label} can't be read: ${parsed.detail}`,
        });
      }
    });
}
