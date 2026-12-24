// Trigger filters (SPEC §6.3 `trigger.filter`, D-14), evaluated by the router in the publish
// transaction. Grammar (no parentheses, `&&` binds tighter than `||`):
//   filter  := cmp (('&&' | '||') cmp)*
//   cmp     := path ('==' | '!=') literal | path 'in' '[' literal (',' literal)* ']'
//   path    := a template path rooted at `event.`
//   literal := "double-quoted string" | number | true | false | null
// A missing path is null. Comparison is strict: "1" does not equal 1, and objects and arrays
// equal nothing (D-97).

import {
  type DataPath,
  lookupPath,
  readPath,
  readStringLiteral,
  templatePathProblem,
} from './flow-path';

export const FILTER_LIMITS = { maxLength: 2000, maxComparisons: 50, maxListItems: 100 } as const;

export type FilterLiteral = string | number | boolean | null;

export interface FilterComparison {
  readonly path: DataPath;
  readonly op: 'eq' | 'neq' | 'in';
  readonly values: readonly FilterLiteral[];
}

/** Disjunction of conjunctions: `any` of the groups, each needing `all` of its comparisons. */
export interface TriggerFilter {
  readonly any: readonly { readonly all: readonly FilterComparison[] }[];
}

export type FilterParse =
  | { readonly ok: true; readonly filter: TriggerFilter }
  | { readonly ok: false; readonly detail: string };

/** D-14 copy for an unreadable filter. */
export const filterErrorMessage = (detail: string) => `Filter can't be read: ${detail}`;

const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const KEYWORD = /^(true|false|null)(?![A-Za-z0-9_])/;

class FilterSyntaxError extends Error {}

class Parser {
  private index = 0;
  private comparisons = 0;

  constructor(private readonly src: string) {}

  parse(): TriggerFilter {
    const any: { all: FilterComparison[] }[] = [{ all: [this.comparison()] }];
    for (;;) {
      this.spaces();
      if (this.index >= this.src.length) break;
      if (this.src.startsWith('&&', this.index)) {
        this.index += 2;
        any[any.length - 1]?.all.push(this.comparison());
      } else if (this.src.startsWith('||', this.index)) {
        this.index += 2;
        any.push({ all: [this.comparison()] });
      } else if (this.src[this.index] === '(' || this.src[this.index] === ')') {
        this.fail('parentheses are not supported; && is applied before ||');
      } else {
        this.fail(`expected && or || ${this.at()}`);
      }
    }
    return { any };
  }

  private comparison(): FilterComparison {
    this.comparisons += 1;
    if (this.comparisons > FILTER_LIMITS.maxComparisons) {
      this.fail(`a filter can have at most ${FILTER_LIMITS.maxComparisons} comparisons`);
    }
    this.spaces();
    if (this.index >= this.src.length) this.fail('expected a comparison at the end');
    const read = readPath(this.src, this.index);
    if (!read.ok) this.fail(read.detail);
    const problem = templatePathProblem(read.path, ['event']);
    if (problem) this.fail(problem);
    this.index = read.end;
    this.spaces();
    if (this.src.startsWith('==', this.index) || this.src.startsWith('!=', this.index)) {
      const op = this.src.startsWith('==', this.index) ? 'eq' : 'neq';
      this.index += 2;
      return { path: read.path, op, values: [this.literal()] };
    }
    if (/^in(?![A-Za-z0-9_])/.test(this.src.slice(this.index))) {
      this.index += 2;
      this.spaces();
      if (this.src[this.index] !== '[') this.fail(`expected "[" after in ${this.at()}`);
      this.index += 1;
      const values: FilterLiteral[] = [this.literal()];
      for (;;) {
        this.spaces();
        const ch = this.src[this.index];
        if (ch === ']') {
          this.index += 1;
          break;
        }
        if (ch !== ',') this.fail(`expected "," or "]" ${this.at()}`);
        this.index += 1;
        values.push(this.literal());
        if (values.length > FILTER_LIMITS.maxListItems) {
          this.fail(`a list can have at most ${FILTER_LIMITS.maxListItems} values`);
        }
      }
      return { path: read.path, op: 'in', values };
    }
    if (this.src[this.index] === '=' && this.src[this.index + 1] !== '=') {
      this.fail(`use == to compare ${this.at()}`);
    }
    this.fail(`expected ==, != or in ${this.at()}`);
  }

  private literal(): FilterLiteral {
    this.spaces();
    const rest = this.src.slice(this.index);
    if (rest.startsWith('"')) {
      const read = readStringLiteral(this.src, this.index);
      if (!read.ok) this.fail(read.detail);
      this.index = read.end;
      return read.value;
    }
    if (rest.startsWith("'")) this.fail(`use double quotes for text ${this.at()}`);
    const keyword = KEYWORD.exec(rest);
    if (keyword) {
      this.index += keyword[0].length;
      return keyword[1] === 'null' ? null : keyword[1] === 'true';
    }
    const number = NUMBER.exec(rest);
    if (number && !/^[A-Za-z0-9_.]/.test(rest.slice(number[0].length))) {
      this.index += number[0].length;
      const value = Number(number[0]);
      if (!Number.isFinite(value)) this.fail(`number out of range ${this.at()}`);
      return value;
    }
    if (rest === '') this.fail('expected a value at the end');
    this.fail(`expected a value ("text", a number, true, false or null) ${this.at()}`);
  }

  private spaces(): void {
    while (this.index < this.src.length && /\s/.test(this.src[this.index] as string))
      this.index += 1;
  }

  private at(): string {
    return `at character ${this.index + 1}`;
  }

  private fail(detail: string): never {
    throw new FilterSyntaxError(detail);
  }
}

/** Parses a trigger filter (D-14). */
export function parseFilter(source: string): FilterParse {
  if (source.length > FILTER_LIMITS.maxLength) {
    return { ok: false, detail: `a filter can be at most ${FILTER_LIMITS.maxLength} characters` };
  }
  if (source.trim() === '') return { ok: false, detail: 'the filter is empty' };
  try {
    return { ok: true, filter: new Parser(source).parse() };
  } catch (error) {
    if (error instanceof FilterSyntaxError) return { ok: false, detail: error.message };
    throw error;
  }
}

const literalEquals = (value: unknown, literal: FilterLiteral): boolean => value === literal;

function compare(comparison: FilterComparison, event: unknown): boolean {
  const lookup = lookupPath(comparison.path, { event });
  const value = lookup.found ? lookup.value : null;
  switch (comparison.op) {
    case 'eq':
      return comparison.values.some((v) => literalEquals(value, v));
    case 'neq':
      return !comparison.values.some((v) => literalEquals(value, v));
    case 'in':
      return comparison.values.some((v) => literalEquals(value, v));
  }
}

/** Evaluates a parsed filter against an event (SPEC §6.2 envelope, or any JSON object). */
export function evaluateFilter(filter: TriggerFilter, event: unknown): boolean {
  return filter.any.some((group) => group.all.every((comparison) => compare(comparison, event)));
}

/**
 * True when an event passes a trigger's optional filter. An absent or blank filter passes
 * everything; an unreadable one throws, since published definitions were validated (D-14).
 */
export function matchesTriggerFilter(filter: string | undefined, event: unknown): boolean {
  if (filter === undefined || filter.trim() === '') return true;
  const parsed = parseFilter(filter);
  if (!parsed.ok) throw new TypeError(filterErrorMessage(parsed.detail));
  return evaluateFilter(parsed.filter, event);
}
