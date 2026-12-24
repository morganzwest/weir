// MCP tool policies (D-223 to D-227): paths, custom pattern safety, locks and the policy schema.

import { describe, expect, it } from 'vitest';
import {
  MCP_TOOL_POLICY_COPY as COPY,
  customPatternProblem,
  lockValueProblem,
  mcpToolPolicySchema,
  outputSchemaPaths,
  parseRedactionPath,
  previewMcpToolRedactionSchema,
  readMcpToolPolicy,
  unlockedInputSchema,
} from './mcp-tool-policy';

describe('parseRedactionPath', () => {
  it('reads names, any name, every item and one item', () => {
    expect(parseRedactionPath('bookings[*].guest.phone')).toEqual({
      ok: true,
      steps: [
        { kind: 'key', key: 'bookings' },
        { kind: 'item', index: null },
        { kind: 'key', key: 'guest' },
        { kind: 'key', key: 'phone' },
      ],
    });
    expect(parseRedactionPath('rooms[0][*].*.code')).toEqual({
      ok: true,
      steps: [
        { kind: 'key', key: 'rooms' },
        { kind: 'item', index: 0 },
        { kind: 'item', index: null },
        { kind: 'anyKey' },
        { kind: 'key', key: 'code' },
      ],
    });
    expect(parseRedactionPath('guest-name')).toMatchObject({ ok: true });
  });

  it('refuses empty parts, stray brackets, reserved names and long paths', () => {
    for (const bad of ['', 'a..b', '.a', 'a.', 'a[x]', 'a[*', '[*]', 'a b ', 'a*b', 'a[-1]']) {
      expect(parseRedactionPath(bad).ok, bad).toBe(false);
    }
    expect(parseRedactionPath('guest.__proto__')).toEqual({
      ok: false,
      problem: COPY.pathReserved,
    });
    expect(parseRedactionPath(Array.from({ length: 13 }, () => 'a').join('.'))).toEqual({
      ok: false,
      problem: COPY.pathLong,
    });
    expect(parseRedactionPath('a'.repeat(301)).ok).toBe(false);
  });
});

describe('outputSchemaPaths', () => {
  it('lists every property and list item in schema order', () => {
    expect(
      outputSchemaPaths({
        type: 'object',
        properties: {
          count: { type: 'integer' },
          units: {
            type: 'array',
            items: {
              type: 'object',
              properties: { unit: { type: 'string' }, guest: { properties: { phone: {} } } },
            },
          },
          'bad.name': { type: 'string' },
        },
      }),
    ).toEqual([
      'count',
      'units',
      'units[*]',
      'units[*].unit',
      'units[*].guest',
      'units[*].guest.phone',
    ]);
    expect(outputSchemaPaths(null)).toEqual([]);
  });
});

describe('customPatternProblem (D-224)', () => {
  it('accepts bounded, simple patterns', () => {
    for (const ok of [
      'ACC-\\d{6}',
      '[A-Z]{2}\\d{6,10}',
      '\\bREF[0-9]{4}\\b',
      '(?:GB|IE)\\d{2}',
      '(?<code>[A-Z]{3})-\\d{4}',
      'a|b|c',
      '\\p{Lu}{2}\\d{1,5}',
      '[+*]{1,3}x',
      '\\d{1,3}?',
    ]) {
      expect(customPatternProblem(ok), ok).toBeNull();
    }
  });

  it('refuses unbounded, nested, back-referencing and lookaround patterns', () => {
    expect(customPatternProblem('\\d+')).toBe(COPY.patternUnbounded);
    expect(customPatternProblem('a*b')).toBe(COPY.patternUnbounded);
    expect(customPatternProblem('a{2,}')).toBe(COPY.patternUnbounded);
    expect(customPatternProblem('(a{1,3}){1,3}')).toBe(COPY.patternNested);
    expect(customPatternProblem('(a|ab){1,5}')).toBe(COPY.patternNested);
    expect(customPatternProblem('((a|b)c){2}')).toBe(COPY.patternNested);
    expect(customPatternProblem('(a)\\1')).toBe(COPY.patternBackReference);
    expect(customPatternProblem('(?<x>a)\\k<x>')).toBe(COPY.patternBackReference);
    expect(customPatternProblem('a(?=b)')).toBe(COPY.patternLookaround);
    expect(customPatternProblem('(?<!a)b')).toBe(COPY.patternLookaround);
    expect(customPatternProblem('a{1,101}')).toBe(COPY.patternRepeat);
    expect(customPatternProblem('\\d{1,50}\\w{1,50}')).toBe(COPY.patternWork);
  });

  it('refuses empty, long and invalid patterns', () => {
    expect(customPatternProblem('')).toBe(COPY.patternEmpty);
    expect(customPatternProblem('a'.repeat(201))).toBe(COPY.patternLong);
    expect(customPatternProblem('(a')).toBe(COPY.patternInvalid);
    expect(customPatternProblem('a{')).toBe(COPY.patternInvalid);
  });

  it('keeps an accepted pattern fast on hostile input', () => {
    const source = '(?:\\d{1,10}x){3}\\d{1,9}y';
    expect(customPatternProblem(source)).toBe(COPY.patternNested);
    const safe = '\\d{1,30}y';
    expect(customPatternProblem(safe)).toBeNull();
    const started = performance.now();
    `${'1'.repeat(200_000)}z`.replace(new RegExp(safe, 'gu'), '');
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('mcpToolPolicySchema', () => {
  it('accepts a full policy and defaults audiences to everyone', () => {
    const parsed = mcpToolPolicySchema.parse({
      redaction: {
        allow: { paths: ['units[*].unit', 'count'] },
        fields: [
          { path: 'units[*].guest.phone', action: 'last', keep: 4 },
          { path: 'units[*].guest.email', action: 'hash', audience: 'agent' },
        ],
        patterns: [
          { kind: 'builtin', builtin: 'card', action: 'replace' },
          { kind: 'custom', name: 'Account', regex: 'ACC-\\d{6}', action: 'remove' },
        ],
      },
      locks: { building: 'Hoxton', guests: 2 },
      cacheSeconds: 60,
      limits: { perMinute: 30, perDay: 1000 },
    });
    expect(parsed.redaction?.allow?.audience).toBe('everyone');
    expect(parsed.redaction?.fields[0]).toEqual({
      path: 'units[*].guest.phone',
      action: 'last',
      keep: 4,
      audience: 'everyone',
    });
    expect(parsed.redaction?.patterns[1]).toMatchObject({ ignoreCase: false });
  });

  it('drops keep from actions that do not use it and asks for it with last', () => {
    expect(
      mcpToolPolicySchema.parse({
        redaction: { fields: [{ path: 'a', action: 'replace', keep: 3 }] },
      }).redaction?.fields[0],
    ).toEqual({ path: 'a', action: 'replace', audience: 'everyone' });
    expect(
      mcpToolPolicySchema.safeParse({ redaction: { fields: [{ path: 'a', action: 'last' }] } })
        .success,
    ).toBe(false);
  });

  it('refuses unsafe patterns, duplicated built-ins and out-of-range numbers', () => {
    const refused = (policy: unknown) => mcpToolPolicySchema.safeParse(policy).success === false;
    expect(
      refused({
        redaction: { patterns: [{ kind: 'custom', name: 'x', regex: '(a+)+$', action: 'remove' }] },
      }),
    ).toBe(true);
    expect(
      refused({
        redaction: {
          patterns: [
            { kind: 'builtin', builtin: 'email', action: 'remove' },
            { kind: 'builtin', builtin: 'email', action: 'hash' },
          ],
        },
      }),
    ).toBe(true);
    expect(refused({ cacheSeconds: 5 })).toBe(true);
    expect(refused({ cacheSeconds: 3601 })).toBe(true);
    expect(refused({ limits: { perMinute: 0 } })).toBe(true);
    expect(refused({ limits: { perDay: 100_001 } })).toBe(true);
    expect(refused({ locks: { note: 'x'.repeat(2001) } })).toBe(true);
    expect(refused({ extra: true })).toBe(true);
  });

  it('reads stored policies and reports unreadable ones as null', () => {
    expect(readMcpToolPolicy({})).toEqual({});
    expect(readMcpToolPolicy(null)).toEqual({});
    expect(readMcpToolPolicy({ cacheSeconds: 'soon' })).toBeNull();
  });
});

describe('locked arguments', () => {
  const inputSchema = {
    type: 'object',
    properties: {
      from: { type: 'string', format: 'date' },
      guests: { type: 'integer' },
      pets: { type: 'boolean' },
      building: { type: 'string', enum: ['Hoxton', 'Shoreditch'] },
      ids: { type: 'array', items: { type: 'string' } },
    },
    required: ['from', 'building'],
  };

  it('checks a value against the argument it locks', () => {
    expect(lockValueProblem(inputSchema, 'building', 'Hoxton')).toBeNull();
    expect(lockValueProblem(inputSchema, 'guests', 2)).toBeNull();
    expect(lockValueProblem(inputSchema, 'ids', ['a'])).toBeNull();
    expect(lockValueProblem(inputSchema, 'building', 'Mars')).toBe(COPY.lockChoice('building'));
    expect(lockValueProblem(inputSchema, 'guests', 2.5)).toBe(
      COPY.lockType('guests', 'a whole number'),
    );
    expect(lockValueProblem(inputSchema, 'pets', 'yes')).toBe(
      COPY.lockType('pets', 'yes or no (true or false)'),
    );
    expect(lockValueProblem(inputSchema, 'nope', 1)).toBe(COPY.lockUnknown('nope'));
    expect(lockValueProblem(inputSchema, 'toString', 1)).toBe(COPY.lockUnknown('toString'));
  });

  it('removes locked arguments from the schema agents and flows see', () => {
    expect(unlockedInputSchema(inputSchema, ['building', 'ids'])).toEqual({
      type: 'object',
      properties: {
        from: { type: 'string', format: 'date' },
        guests: { type: 'integer' },
        pets: { type: 'boolean' },
      },
      required: ['from'],
    });
    expect(unlockedInputSchema(inputSchema, [])).toBe(inputSchema);
  });
});

describe('previewMcpToolRedactionSchema', () => {
  it('needs a sample or arguments', () => {
    expect(previewMcpToolRedactionSchema.safeParse({ redaction: {} }).success).toBe(false);
    expect(previewMcpToolRedactionSchema.safeParse({ redaction: {}, sample: '{}' }).success).toBe(
      true,
    );
    expect(previewMcpToolRedactionSchema.safeParse({ redaction: {}, args: '{}' }).success).toBe(
      true,
    );
  });
});
