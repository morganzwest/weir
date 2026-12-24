// Data paths shared by templates, trigger filters, delay targets and conditions (SPEC §6.3,
// D-11, D-14, D-97). A path is parsed once into segments and evaluated by walking own
// properties of plain JSON values: no `eval`, no prototype access, no getters.

/** Roots a template path may start with (SPEC §6.3). */
export const TEMPLATE_ROOTS = ['event', 'steps', 'run'] as const;
/**
 * D-247: a For each step's inputs may also read `item`, the list item the child run is for
 * (`{{ item }}`, `{{ item.name }}`). No other setting may.
 */
export const ITEM_TEMPLATE_ROOTS = ['event', 'steps', 'run', 'item'] as const;
export type TemplateRoot = (typeof ITEM_TEMPLATE_ROOTS)[number];

/** Top-level fields of the trigger event a path may read (SPEC §6.2). */
export const EVENT_PATH_FIELDS = [
  'id',
  'name',
  'ts',
  'data',
  'source',
  'correlationId',
  'causationId',
  'hop',
  'test',
  'meta',
  'contractId',
  'contractVersion',
  'idempotencyKey',
] as const;

/** Fields of the run a path may read (D-97). */
export const RUN_PATH_FIELDS = [
  'id',
  'flowId',
  'flowVersion',
  'correlationId',
  'hop',
  'test',
  'startedAt',
] as const;

/** Segment names refused anywhere in a path, so a path can never reach an object prototype. */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

export const PATH_LIMITS = { maxLength: 500, maxSegments: 32 } as const;

export type PathSegment = string | number;

/** A parsed path. `root` is the first identifier; `segments` follow it. */
export interface DataPath {
  readonly root: string;
  readonly segments: readonly PathSegment[];
}

export type PathParse =
  | { readonly ok: true; readonly path: DataPath; readonly end: number }
  | { readonly ok: false; readonly detail: string };

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

const isIdentStart = (ch: string | undefined): boolean => ch !== undefined && IDENT_START.test(ch);

const at = (index: number) => `at character ${index + 1}`;

function readIdentifier(src: string, start: number): { name: string; end: number } | null {
  if (!isIdentStart(src[start])) return null;
  let end = start + 1;
  while (end < src.length && IDENT_PART.test(src[end] as string)) end += 1;
  return { name: src.slice(start, end), end };
}

function skipSpaces(src: string, index: number): number {
  let i = index;
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) i += 1;
  return i;
}

/**
 * Reads a JSON double-quoted string starting at `start` (which must be `"`).
 * Returns the decoded value and the index after the closing quote.
 */
export function readStringLiteral(
  src: string,
  start: number,
): { ok: true; value: string; end: number } | { ok: false; detail: string } {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      try {
        const value: unknown = JSON.parse(src.slice(start, i + 1));
        if (typeof value === 'string') return { ok: true, value, end: i + 1 };
      } catch {
        // fall through to the error below
      }
      return { ok: false, detail: `invalid escape in the string ${at(start)}` };
    }
    if (ch === '\n' || ch === '\r') break;
    i += 1;
  }
  return { ok: false, detail: `unclosed string ${at(start)}` };
}

/**
 * Reads a path starting at `start`: `root(.name | ["name"] | [index])*`.
 * Stops at the first character that cannot continue the path and reports where it ended.
 */
export function readPath(src: string, start: number): PathParse {
  const root = readIdentifier(src, start);
  if (!root) return { ok: false, detail: `expected a path ${at(start)}` };
  if (FORBIDDEN_SEGMENTS.has(root.name)) {
    return { ok: false, detail: `"${root.name}" is not allowed in a path` };
  }
  const segments: PathSegment[] = [];
  let i = root.end;
  for (;;) {
    const ch = src[i];
    if (ch === '.') {
      const ident = readIdentifier(src, i + 1);
      if (!ident) {
        return /[0-9]/.test(src[i + 1] ?? '')
          ? { ok: false, detail: `use [${src[i + 1]}] for an array index ${at(i)}` }
          : { ok: false, detail: `expected a field name after "." ${at(i)}` };
      }
      segments.push(ident.name);
      i = ident.end;
    } else if (ch === '[') {
      const inner = skipSpaces(src, i + 1);
      const first = src[inner];
      let segment: PathSegment;
      let after: number;
      if (first === '"') {
        const literal = readStringLiteral(src, inner);
        if (!literal.ok) return literal;
        segment = literal.value;
        after = literal.end;
      } else if (first !== undefined && /[0-9]/.test(first)) {
        let end = inner;
        while (end < src.length && /[0-9]/.test(src[end] as string)) end += 1;
        const digits = src.slice(inner, end);
        if (digits.length > 1 && digits.startsWith('0')) {
          return { ok: false, detail: `array index has a leading zero ${at(inner)}` };
        }
        segment = Number(digits);
        if (!Number.isSafeInteger(segment)) {
          return { ok: false, detail: `array index is too large ${at(inner)}` };
        }
        after = end;
      } else if (first === "'") {
        return { ok: false, detail: `use double quotes inside [ ] ${at(inner)}` };
      } else {
        return { ok: false, detail: `expected "name" or an index inside [ ] ${at(inner)}` };
      }
      const close = skipSpaces(src, after);
      if (src[close] !== ']') return { ok: false, detail: `expected "]" ${at(close)}` };
      segments.push(segment);
      i = close + 1;
    } else {
      break;
    }
    const last = segments[segments.length - 1];
    if (typeof last === 'string' && FORBIDDEN_SEGMENTS.has(last)) {
      return { ok: false, detail: `"${last}" is not allowed in a path` };
    }
    if (segments.length > PATH_LIMITS.maxSegments) {
      return { ok: false, detail: `a path can have at most ${PATH_LIMITS.maxSegments} parts` };
    }
  }
  if (i - start > PATH_LIMITS.maxLength) {
    return { ok: false, detail: `a path can be at most ${PATH_LIMITS.maxLength} characters` };
  }
  return { ok: true, path: { root: root.name, segments }, end: i };
}

/** Parses a whole string as one path (surrounding spaces allowed). */
export function parsePath(src: string): PathParse {
  const start = skipSpaces(src, 0);
  const result = readPath(src, start);
  if (!result.ok) return result;
  const end = skipSpaces(src, result.end);
  if (end !== src.length) return { ok: false, detail: `unexpected "${src[end]}" ${at(end)}` };
  return { ok: true, path: result.path, end };
}

/**
 * Checks that a path is a valid template path: rooted at `event`, `steps` or `run`, naming a
 * known event or run field, and naming a step under `steps`. Returns an error detail or null.
 */
export function templatePathProblem(
  path: DataPath,
  roots: readonly TemplateRoot[] = TEMPLATE_ROOTS,
): string | null {
  if (!(roots as readonly string[]).includes(path.root)) {
    const allowed = roots.join(', ').replace(/, ([^,]*)$/, ' or $1');
    return `paths start with ${allowed}, not "${path.root}"`;
  }
  const [first] = path.segments;
  if (path.root === 'steps') {
    if (first === undefined) return 'name a step, for example steps["Step name"]';
    if (typeof first !== 'string') return 'steps are named, for example steps["Step name"]';
  }
  if (path.root === 'event' && first !== undefined) {
    if (typeof first !== 'string' || !(EVENT_PATH_FIELDS as readonly string[]).includes(first)) {
      return `event has no field ${formatSegment(first)}`;
    }
  }
  if (path.root === 'run' && first !== undefined) {
    if (typeof first !== 'string' || !(RUN_PATH_FIELDS as readonly string[]).includes(first)) {
      return `run has no field ${formatSegment(first)}`;
    }
  }
  return null;
}

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function formatSegment(segment: PathSegment): string {
  if (typeof segment === 'number') return `[${segment}]`;
  return SIMPLE_NAME.test(segment) ? segment : JSON.stringify(segment);
}

/** Canonical text of a path, used in warnings (never contains data values). */
export function formatPath(path: DataPath): string {
  let out = path.root;
  path.segments.forEach((segment, i) => {
    // Step names are always quoted, as the builder writes them: steps["Look up"].unit.
    const stepName = path.root === 'steps' && i === 0;
    if (typeof segment === 'number') out += `[${segment}]`;
    else if (SIMPLE_NAME.test(segment) && !stepName) out += `.${segment}`;
    else out += `[${JSON.stringify(segment)}]`;
  });
  return out;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export type PathLookup =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false };

/**
 * Walks `segments` from `start` through own properties of plain objects and array indexes.
 * Anything else (a missing key, an `undefined` value, a primitive in the middle) is "not found".
 */
export function lookupSegments(start: unknown, segments: readonly PathSegment[]): PathLookup {
  let current: unknown = start;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (typeof segment !== 'number' || segment >= current.length) return { found: false };
      current = current[segment];
    } else if (isPlainObject(current)) {
      const key = String(segment);
      if (!Object.hasOwn(current, key)) return { found: false };
      current = current[key];
    } else {
      return { found: false };
    }
    if (current === undefined) return { found: false };
  }
  return current === undefined ? { found: false } : { found: true, value: current };
}

/** Evaluation context of a template (SPEC §6.3): the trigger event, step outputs by name, the run. */
export type TemplateContext = {
  readonly event?: unknown;
  /** Step outputs keyed by step name (step names are checkpoint keys). */
  readonly steps?: Readonly<Record<string, unknown>>;
  readonly run?: unknown;
  /** D-247: the list item a For each child is for; only its inputs may read it. */
  readonly item?: unknown;
};

/** Resolves a path against a context whose keys are the path roots. */
export function lookupPath(path: DataPath, context: Readonly<Record<string, unknown>>): PathLookup {
  if (!Object.hasOwn(context, path.root)) return { found: false };
  return lookupSegments(context[path.root], path.segments);
}
