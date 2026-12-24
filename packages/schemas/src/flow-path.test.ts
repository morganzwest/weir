import { describe, expect, it } from 'vitest';
import {
  formatPath,
  lookupPath,
  lookupSegments,
  parsePath,
  readPath,
  templatePathProblem,
} from './flow-path';

const path = (src: string) => {
  const parsed = parsePath(src);
  if (!parsed.ok) throw new Error(parsed.detail);
  return parsed.path;
};

describe('parsePath', () => {
  it('reads dot, quoted bracket and index segments', () => {
    expect(path('event.data.items[0]["first name"].x')).toEqual({
      root: 'event',
      segments: ['data', 'items', 0, 'first name', 'x'],
    });
  });

  it('reads a step name with escaped quotes', () => {
    expect(path('steps["Say \\"hi\\""].text').segments).toEqual(['Say "hi"', 'text']);
  });

  it('allows spaces inside brackets and around the path', () => {
    expect(path('  steps[ "Compose reply" ].text ')).toEqual({
      root: 'steps',
      segments: ['Compose reply', 'text'],
    });
  });

  it.each([
    ['event.', 'expected a field name after "."'],
    ['event.data.0', 'use [0] for an array index'],
    ["steps['x']", 'use double quotes inside [ ]'],
    ['event.data[01]', 'leading zero'],
    ['event.data["x"', 'expected "]"'],
    ['event.data["x]', 'unclosed string'],
    ['event.data[x]', 'expected "name" or an index'],
    ['1event', 'expected a path'],
    ['event data', 'unexpected "d"'],
    ['event.__proto__', '"__proto__" is not allowed'],
    ['event.data["constructor"]', '"constructor" is not allowed'],
    ['prototype.x', '"prototype" is not allowed'],
  ])('refuses %s', (src, detail) => {
    const parsed = parsePath(src);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain(detail);
  });

  it('refuses paths that are too deep', () => {
    expect(parsePath(`event${'.a'.repeat(33)}`).ok).toBe(false);
    expect(parsePath(`event${'.a'.repeat(32)}`).ok).toBe(true);
  });

  it('reports where a path ends inside a longer text', () => {
    const read = readPath('event.data.x == "a"', 0);
    expect(read.ok && read.end).toBe(12);
  });
});

describe('templatePathProblem', () => {
  it('accepts the three SPEC roots', () => {
    expect(templatePathProblem(path('event.data.x'))).toBeNull();
    expect(templatePathProblem(path('steps["Look up"].unit'))).toBeNull();
    expect(templatePathProblem(path('run.correlationId'))).toBeNull();
    expect(templatePathProblem(path('event'))).toBeNull();
  });

  it('refuses an unknown root', () => {
    expect(templatePathProblem(path('severity'))).toBe(
      'paths start with event, steps or run, not "severity"',
    );
  });

  it('refuses unknown event and run fields', () => {
    expect(templatePathProblem(path('event.date.x'))).toBe('event has no field date');
    expect(templatePathProblem(path('run.secret'))).toBe('run has no field secret');
    expect(templatePathProblem(path('event[0]'))).toBe('event has no field [0]');
  });

  it('needs a step name under steps', () => {
    expect(templatePathProblem(path('steps'))).toContain('name a step');
    expect(templatePathProblem(path('steps[0]'))).toContain('steps are named');
  });

  it('limits roots when asked', () => {
    expect(templatePathProblem(path('steps["x"]'), ['event'])).toBe(
      'paths start with event, not "steps"',
    );
  });
});

describe('formatPath', () => {
  it('prints a canonical path', () => {
    expect(formatPath(path('steps[ "Compose reply" ]["text"][0].ok'))).toBe(
      'steps["Compose reply"].text[0].ok',
    );
  });
});

describe('lookupSegments', () => {
  const data = { a: { b: [10, { c: null }] }, s: 'text', u: undefined };

  it('walks objects and arrays', () => {
    expect(lookupSegments(data, ['a', 'b', 0])).toEqual({ found: true, value: 10 });
    expect(lookupSegments(data, ['a', 'b', 1, 'c'])).toEqual({ found: true, value: null });
  });

  it('treats missing keys, undefined, out-of-range indexes and primitives as not found', () => {
    expect(lookupSegments(data, ['x'])).toEqual({ found: false });
    expect(lookupSegments(data, ['u'])).toEqual({ found: false });
    expect(lookupSegments(data, ['a', 'b', 5])).toEqual({ found: false });
    expect(lookupSegments(data, ['a', 'b', 'length'])).toEqual({ found: false });
    expect(lookupSegments(data, ['s', 'length'])).toEqual({ found: false });
    expect(lookupSegments(data, ['a', 'b', 1, 'c', 'd'])).toEqual({ found: false });
  });

  it('never reads inherited or prototype properties', () => {
    expect(lookupSegments({}, ['toString'])).toEqual({ found: false });
    expect(lookupSegments({}, ['hasOwnProperty'])).toEqual({ found: false });
    expect(lookupSegments(new Date(0), ['getTime'])).toEqual({ found: false });
    const withGetter = Object.create({ secret: 1 }) as object;
    expect(lookupSegments(withGetter, ['secret'])).toEqual({ found: false });
  });

  it('reads objects without a prototype', () => {
    const bare = Object.assign(Object.create(null) as object, { k: 1 });
    expect(lookupSegments(bare, ['k'])).toEqual({ found: true, value: 1 });
  });
});

describe('lookupPath', () => {
  it('starts at the root key of the context', () => {
    expect(lookupPath(path('run.id'), { run: { id: 'run_1' } })).toEqual({
      found: true,
      value: 'run_1',
    });
    expect(lookupPath(path('run.id'), {})).toEqual({ found: false });
  });
});
