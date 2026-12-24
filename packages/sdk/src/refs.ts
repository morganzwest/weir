// References to run data (SPEC §6.3 templates, D-97). `event.data.reservationId` or a step's
// result such as `classify.decision` is a reference: used on its own as a step value it becomes
// the template `{{ event.data.reservationId }}`, and inside a template literal it is replaced by
// that placeholder, so `\`New ${classify.decision} fault\`` becomes
// `New {{ steps["Classify severity"].decision }} fault`. Nothing is evaluated: references only
// describe paths that the engine reads when the flow runs.

/** `item` is the list item a For each child is for; only its inputs may read it (D-247). */
export type RefRoot = 'event' | 'steps' | 'run' | 'item';
export type PathSegment = string | number;

const REF = Symbol.for('weir.sdk.ref');

interface RefInfo {
  readonly root: RefRoot;
  readonly segments: readonly PathSegment[];
  /** Set on the handle a step call returns, so conditions can name the step. */
  readonly stepKey?: number;
}

/**
 * A path into run data. Any property is another reference; the type allows `undefined` only so
 * code compiled with `noUncheckedIndexedAccess` can pass `event.data.x` without a `!`.
 */
export interface Ref {
  readonly [key: string]: Ref;
}

/** A value a step setting accepts where the platform takes a template. */
export type Expr = string | Ref | undefined;

/** Property names a reference cannot have, because JavaScript itself asks for them. */
export const RESERVED_REF_KEYS: ReadonlySet<string> = new Set([
  'then',
  'toJSON',
  'toString',
  'valueOf',
  'constructor',
  'prototype',
  '__proto__',
]);

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const INDEX = /^(0|[1-9][0-9]{0,14})$/;

/**
 * The template path of a reference, as the builder writes it: `event.data.reservationId`,
 * `steps["Look up"].unit`, `steps["Shortlist"].items[0]`. Property names that are whole numbers
 * are array indexes.
 */
export function formatRefPath(root: RefRoot, segments: readonly PathSegment[]): string {
  let out: string = root;
  segments.forEach((segment, i) => {
    const text = String(segment);
    if (root === 'steps' && i === 0) out += `[${JSON.stringify(text)}]`;
    else if (INDEX.test(text)) out += `[${text}]`;
    else if (SIMPLE_NAME.test(text)) out += `.${text}`;
    else out += `[${JSON.stringify(text)}]`;
  });
  return out;
}

const placeholder = (info: RefInfo) => `{{ ${formatRefPath(info.root, info.segments)} }}`;

export function makeRef(root: RefRoot, segments: readonly PathSegment[], stepKey?: number): Ref {
  const info: RefInfo = stepKey === undefined ? { root, segments } : { root, segments, stepKey };
  const render = () => placeholder(info);
  return new Proxy(Object.create(null) as object, {
    get(_target, key) {
      if (key === REF) return info;
      if (key === Symbol.toPrimitive || key === 'toString' || key === 'toJSON') return render;
      if (typeof key === 'symbol' || key === 'then' || RESERVED_REF_KEYS.has(key)) return undefined;
      return makeRef(root, [...segments, key]);
    },
    has: (_target, key) => key === REF,
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    ownKeys: () => [],
  }) as Ref;
}

/** The path behind a reference, or undefined for any other value. */
export function refInfo(value: unknown): RefInfo | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  try {
    return REF in value ? ((value as Record<symbol, RefInfo>)[REF] ?? undefined) : undefined;
  } catch {
    return undefined;
  }
}

export const isRef = (value: unknown): value is Ref => refInfo(value) !== undefined;

/** `steps["Name"]`: the result of any step by name, including steps in other branches. */
export function stepsRoot(): Readonly<Record<string, Ref>> {
  return new Proxy(Object.create(null) as Record<string, Ref>, {
    get(_target, key) {
      if (typeof key !== 'string' || key === 'then') return undefined;
      return makeRef('steps', [key]);
    },
  });
}
