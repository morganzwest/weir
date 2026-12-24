// Response redaction (D-223, D-224): field rules, the allow-list, pattern rules, audiences,
// hashing and the rules hash. Pure: every case is deterministic.

import { type ToolRedactionInput, toolRedactionSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  compileRedaction,
  ibanValid,
  KEPT_MASK,
  luhnValid,
  planRedaction,
  redactionHasher,
  redactionUsesHash,
  stableJson,
  unavailableHasher,
} from './redaction';

const key = new Uint8Array(32).fill(7);
const hash = redactionHasher(key);
const redaction = (input: ToolRedactionInput) => toolRedactionSchema.parse(input);
const everyone = (input: ToolRedactionInput, value: Record<string, unknown>) => {
  const plan = planRedaction(redaction(input), 'everyone', hash);
  if (!plan) throw new Error('expected a plan');
  return plan.apply(value);
};

const bookings = () => ({
  count: 2,
  bookings: [
    {
      ref: 'BK-1001',
      guest: { name: 'Amelia Hart', phone: '+44 7700 900123', email: 'amelia@example.com' },
      nights: 3,
    },
    {
      ref: 'BK-1002',
      guest: { name: 'Sam Ode', phone: '07700 900456', email: null },
      nights: 1,
    },
  ],
});

describe('field rules', () => {
  it('removes, replaces, keeps the last characters and hashes by path', () => {
    const result = everyone(
      {
        fields: [
          { path: 'bookings[*].guest.phone', action: 'last', keep: 3 },
          { path: 'bookings[*].guest.name', action: 'replace' },
          { path: 'bookings[*].guest.email', action: 'hash' },
          { path: 'bookings[0].ref', action: 'remove' },
        ],
      },
      bookings(),
    );
    expect(result.output).toEqual({
      count: 2,
      bookings: [
        {
          guest: {
            name: '[redacted]',
            phone: `${KEPT_MASK}123`,
            email: hash('amelia@example.com'),
          },
          nights: 3,
        },
        // A null value stays null and is not counted.
        {
          ref: 'BK-1002',
          guest: { name: '[redacted]', phone: `${KEPT_MASK}456`, email: null },
          nights: 1,
        },
      ],
    });
    expect(result.count).toBe(6);
  });

  it('never changes the value it was given', () => {
    const value = bookings();
    const before = JSON.stringify(value);
    everyone({ fields: [{ path: 'bookings', action: 'remove' }] }, value);
    expect(JSON.stringify(value)).toBe(before);
  });

  it('matches any name with * and removes list items', () => {
    expect(
      everyone(
        { fields: [{ path: 'rooms.*.code', action: 'replace' }] },
        { rooms: { a: { code: '1234', floor: 1 }, b: { code: '9876' } } },
      ).output,
    ).toEqual({ rooms: { a: { code: '[redacted]', floor: 1 }, b: { code: '[redacted]' } } });
    expect(
      everyone({ fields: [{ path: 'codes[*]', action: 'remove' }] }, { codes: ['1', '2'], n: 1 }),
    ).toEqual({ output: { codes: [], n: 1 }, count: 2 });
    expect(
      everyone({ fields: [{ path: 'codes[1]', action: 'remove' }] }, { codes: ['1', '2', '3'] })
        .output,
    ).toEqual({ codes: ['1', '3'] });
  });

  it('keeps nothing readable when the value is not longer than what is kept', () => {
    expect(
      everyone({ fields: [{ path: 'pin', action: 'last', keep: 4 }] }, { pin: '1234' }).output,
    ).toEqual({ pin: KEPT_MASK });
    expect(
      everyone({ fields: [{ path: 'n', action: 'last', keep: 2 }] }, { n: 123456 }).output,
    ).toEqual({ n: `${KEPT_MASK}56` });
    expect(
      everyone({ fields: [{ path: 'o', action: 'last', keep: 2 }] }, { o: { a: 1 } }).output,
    ).toEqual({ o: '[redacted]' });
  });

  it('hashes objects by their canonical JSON and leaves paths that are not there', () => {
    const a = everyone({ fields: [{ path: 'g', action: 'hash' }] }, { g: { b: 1, a: 2 } });
    const b = everyone({ fields: [{ path: 'g', action: 'hash' }] }, { g: { a: 2, b: 1 } });
    expect(a.output.g).toBe(b.output.g);
    expect(
      everyone({ fields: [{ path: 'missing.deep[*].x', action: 'remove' }] }, { other: 1 }),
    ).toEqual({ output: { other: 1 }, count: 0 });
    expect(
      everyone({ fields: [{ path: 'x[*].y', action: 'remove' }] }, { x: 'not a list' }),
    ).toEqual({ output: { x: 'not a list' }, count: 0 });
  });

  it('never writes an own __proto__ into the result', () => {
    const value = JSON.parse('{"__proto__": {"polluted": true}, "a": "x"}') as Record<
      string,
      unknown
    >;
    const result = everyone({ fields: [{ path: '*', action: 'replace' }] }, value);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(result.output.a).toBe('[redacted]');
  });
});

describe('allow-list', () => {
  it('returns only the listed paths, with the containers on the way', () => {
    const result = everyone(
      { allow: { paths: ['count', 'bookings[*].ref', 'bookings[*].guest.name'] } },
      bookings(),
    );
    expect(result.output).toEqual({
      count: 2,
      bookings: [
        { ref: 'BK-1001', guest: { name: 'Amelia Hart' } },
        { ref: 'BK-1002', guest: { name: 'Sam Ode' } },
      ],
    });
    // phone and email of each guest, and nights of each booking.
    expect(result.count).toBe(6);
  });

  it('hides fields a server adds later and keeps whole values under a listed path', () => {
    const result = everyone(
      { allow: { paths: ['bookings'] } },
      { ...bookings(), newSecret: 'x', nested: { more: 1 } },
    );
    expect(Object.keys(result.output)).toEqual(['bookings']);
    expect(result.output.bookings).toEqual(bookings().bookings);
  });

  it('drops a value the path goes through when it is not an object', () => {
    expect(everyone({ allow: { paths: ['guest.name'] } }, { guest: 'Sam', n: 1 })).toEqual({
      output: {},
      count: 2,
    });
  });

  it('keeps one item of a list by index', () => {
    expect(everyone({ allow: { paths: ['units[1]'] } }, { units: ['a', 'b', 'c'] }).output).toEqual(
      { units: ['b'] },
    );
  });

  it('runs before the field rules, which apply to what is left', () => {
    expect(
      everyone(
        {
          allow: { paths: ['bookings[*].guest'] },
          fields: [{ path: 'bookings[*].guest.phone', action: 'remove' }],
        },
        bookings(),
      ).output,
    ).toEqual({
      bookings: [
        { guest: { name: 'Amelia Hart', email: 'amelia@example.com' } },
        { guest: { name: 'Sam Ode', email: null } },
      ],
    });
  });
});

describe('pattern rules', () => {
  const text = (input: ToolRedactionInput, value: string) =>
    everyone(input, { text: value }).output.text;

  it('finds card numbers that pass the Luhn check, grouped like cards', () => {
    const rule = {
      patterns: [{ kind: 'builtin', builtin: 'card', action: 'replace' }],
    } satisfies ToolRedactionInput;
    expect(text(rule, 'Card 4111 1111 1111 1111 on file')).toBe('Card [redacted] on file');
    expect(text(rule, 'Card 4111-1111-1111-1111.')).toBe('Card [redacted].');
    expect(text(rule, '378282246310005')).toBe('[redacted]');
    // Fails Luhn, or grouped like a date range: left alone.
    expect(text(rule, '4111 1111 1111 1112')).toBe('4111 1111 1111 1112');
    expect(text(rule, '2026-12-10-2026-12-11')).toBe('2026-12-10-2026-12-11');
    expect(text(rule, 'id 41111111111111110000')).toBe('id 41111111111111110000');
  });

  it('finds email addresses', () => {
    const rule = {
      patterns: [{ kind: 'builtin', builtin: 'email', action: 'replace' }],
    } satisfies ToolRedactionInput;
    expect(text(rule, 'Write to amelia.hart+stay@mail.example.co.uk today')).toBe(
      'Write to [redacted] today',
    );
    expect(text(rule, 'not an address: a@b')).toBe('not an address: a@b');
  });

  it('finds phone numbers but not dates, prices or long IDs', () => {
    const rule = {
      patterns: [{ kind: 'builtin', builtin: 'phone', action: 'replace' }],
    } satisfies ToolRedactionInput;
    expect(text(rule, 'Call +44 7700 900123 now')).toBe('Call [redacted] now');
    expect(text(rule, 'Call 07700 900123.')).toBe('Call [redacted].');
    expect(text(rule, 'Office 020 7946 0000')).toBe('Office [redacted]');
    expect(text(rule, 'US (555) 123-4567')).toBe('US [redacted]');
    expect(text(rule, 'Room 12 07700 900123')).toBe('Room 12 [redacted]');
    for (const keep of [
      'From 2026-12-10 to 2026-12-12',
      'Rate 18500 pence',
      'Booking 1733832000',
      'Order 12345678',
    ]) {
      expect(text(rule, keep)).toBe(keep);
    }
  });

  it('finds UK postcodes and IBANs with a valid checksum', () => {
    expect(
      text(
        { patterns: [{ kind: 'builtin', builtin: 'uk_postcode', action: 'replace' }] },
        'At EC1V 9HX and sw1a1aa, not A320NEO',
      ),
    ).toBe('At [redacted] and [redacted], not A320NEO');
    const iban = {
      patterns: [{ kind: 'builtin', builtin: 'iban', action: 'replace' }],
    } satisfies ToolRedactionInput;
    expect(text(iban, 'Pay GB82 WEST 1234 5698 7654 32 PAID')).toBe('Pay [redacted] PAID');
    expect(text(iban, 'Pay GB82WEST12345698765432.')).toBe('Pay [redacted].');
    expect(text(iban, 'Not GB82 WEST 1234 5698 7654 33')).toBe('Not GB82 WEST 1234 5698 7654 33');
  });

  it('hashes the same number written two ways to the same value', () => {
    const rule = {
      patterns: [{ kind: 'builtin', builtin: 'card', action: 'hash' }],
    } satisfies ToolRedactionInput;
    expect(text(rule, '4111 1111 1111 1111')).toBe(text(rule, '4111111111111111'));
    expect(text(rule, '4111111111111111')).toMatch(/^hash_[0-9a-f]{24}$/);
  });

  it('applies custom patterns, removing or keeping the last characters', () => {
    expect(
      text(
        {
          patterns: [
            { kind: 'custom', name: 'Account', regex: 'ACC-\\d{6}', action: 'last', keep: 2 },
          ],
        },
        'acc ACC-123456 and ACC-654321',
      ),
    ).toBe(`acc ${KEPT_MASK}56 and ${KEPT_MASK}21`);
    expect(
      text(
        {
          patterns: [
            {
              kind: 'custom',
              name: 'Code',
              regex: 'code \\d{4}',
              ignoreCase: true,
              action: 'remove',
            },
          ],
        },
        'Your CODE 1234.',
      ),
    ).toBe('Your .');
  });

  it('skips empty matches, object keys and non-string values, and counts each match', () => {
    const result = everyone(
      {
        patterns: [
          { kind: 'custom', name: 'Maybe', regex: '\\d{0,3}', action: 'replace' },
          { kind: 'builtin', builtin: 'email', action: 'remove' },
        ],
      },
      { 'a@b.co': 'x', list: ['a@b.co', 12, true, null, { deep: 'c@d.org and e@f.net' }] },
    );
    expect(result.output).toEqual({
      'a@b.co': 'x',
      list: ['', 12, true, null, { deep: ' and ' }],
    });
    expect(result.count).toBe(3);
  });

  it('stays fast on hostile input', () => {
    const plan = planRedaction(
      redaction({
        patterns: [
          { kind: 'builtin', builtin: 'card', action: 'replace' },
          { kind: 'builtin', builtin: 'email', action: 'replace' },
          { kind: 'builtin', builtin: 'phone', action: 'replace' },
          { kind: 'builtin', builtin: 'uk_postcode', action: 'replace' },
          { kind: 'builtin', builtin: 'iban', action: 'replace' },
          { kind: 'custom', name: 'x', regex: '\\d{1,30}y', action: 'replace' },
        ],
      }),
      'everyone',
      hash,
    );
    const hostile = {
      a: '1'.repeat(100_000),
      b: `${'a.'.repeat(30_000)}@`,
      c: '1 '.repeat(40_000),
      d: `GB82${' WEST'.repeat(20_000)}`,
    };
    const started = performance.now();
    plan?.apply(hostile);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('audiences and plans', () => {
  const input = redaction({
    allow: { paths: ['bookings'], audience: 'agent' },
    fields: [
      { path: 'bookings[*].guest.phone', action: 'remove' },
      { path: 'bookings[*].guest.name', action: 'replace', audience: 'agent' },
    ],
    patterns: [{ kind: 'builtin', builtin: 'email', action: 'hash', audience: 'agent' }],
  });

  it('splits the rules by audience; the agent plan runs on the everyone output', () => {
    const plans = compileRedaction(input, hash);
    const first = plans.everyone?.apply(bookings());
    expect(first?.count).toBe(2);
    const second = plans.agent?.apply(first?.output ?? {});
    expect(second?.output).toEqual({
      bookings: [
        {
          ref: 'BK-1001',
          guest: { name: '[redacted]', email: hash('amelia@example.com') },
          nights: 3,
        },
        { ref: 'BK-1002', guest: { name: '[redacted]', email: null }, nights: 1 },
      ],
    });
    // count dropped by the agent's allow-list, two names and one email.
    expect(second?.count).toBe(4);
  });

  it('has no plan for an audience without rules', () => {
    expect(
      compileRedaction(redaction({ fields: [{ path: 'a', action: 'remove' }] }), hash).agent,
    ).toBeNull();
    expect(compileRedaction(undefined, hash)).toEqual({ everyone: null, agent: null });
  });

  it('names the rules applied with a stable hash that changes with the rules', () => {
    const one = compileRedaction(input, hash);
    const two = compileRedaction(input, unavailableHasher);
    expect(one.everyone?.rulesHash).toMatch(/^[0-9a-f]{64}$/);
    expect(one.everyone?.rulesHash).toBe(two.everyone?.rulesHash);
    expect(one.everyone?.rulesHash).not.toBe(one.agent?.rulesHash);
    const changed = compileRedaction(
      redaction({ fields: [{ path: 'bookings[*].guest.phone', action: 'replace' }] }),
      hash,
    );
    expect(changed.everyone?.rulesHash).not.toBe(one.everyone?.rulesHash);
  });

  it('knows when the workspace key is needed', () => {
    expect(redactionUsesHash(input)).toBe(true);
    expect(redactionUsesHash(redaction({ fields: [{ path: 'a', action: 'remove' }] }))).toBe(false);
    expect(redactionUsesHash(undefined)).toBe(false);
  });
});

describe('hashing', () => {
  it('is keyed: the same value hashes differently in another workspace', () => {
    const other = redactionHasher(new Uint8Array(32).fill(8));
    expect(hash('amelia@example.com')).toBe(hash('amelia@example.com'));
    expect(hash('amelia@example.com')).not.toBe(other('amelia@example.com'));
    expect(unavailableHasher('x')).toBe('[redacted]');
  });

  it('serialises JSON with sorted keys, leaving out undefined ones like JSON does', () => {
    expect(stableJson({ b: [2, { d: 1, c: null }], a: 'x' })).toBe(
      '{"a":"x","b":[2,{"c":null,"d":1}]}',
    );
    expect(stableJson({ name: 'from', format: undefined, type: 'text' })).toBe(
      stableJson({ type: 'text', name: 'from' }),
    );
  });

  it('checks Luhn and IBAN checksums', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    expect(luhnValid('')).toBe(false);
    expect(ibanValid('GB82WEST12345698765432')).toBe(true);
    expect(ibanValid('DE89370400440532013000')).toBe(true);
    expect(ibanValid('GB82WEST12345698765433')).toBe(false);
  });
});
