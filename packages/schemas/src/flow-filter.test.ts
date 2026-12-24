import { describe, expect, it } from 'vitest';
import {
  evaluateFilter,
  FILTER_LIMITS,
  filterErrorMessage,
  matchesTriggerFilter,
  parseFilter,
} from './flow-filter';

const event = {
  id: 'evt_01',
  name: 'guest.message.received',
  hop: 0,
  test: false,
  data: {
    channel: 'WhatsApp',
    count: 3,
    vip: true,
    none: null,
    nested: { city: 'London' },
    list: ['a'],
    'first name': 'Amelia',
  },
};

const matches = (filter: string, e: unknown = event) => matchesTriggerFilter(filter, e);

describe('parseFilter (D-14)', () => {
  it('parses the prototype example', () => {
    expect(parseFilter('event.data.channel == "WhatsApp"')).toEqual({
      ok: true,
      filter: {
        any: [
          {
            all: [
              {
                path: { root: 'event', segments: ['data', 'channel'] },
                op: 'eq',
                values: ['WhatsApp'],
              },
            ],
          },
        ],
      },
    });
  });

  it('binds && tighter than ||', () => {
    const parsed = parseFilter('event.data.a == 1 || event.data.b == 2 && event.data.c == 3');
    expect(parsed.ok && parsed.filter.any.map((g) => g.all.length)).toEqual([1, 2]);
  });

  it('parses in-lists with every literal kind', () => {
    const parsed = parseFilter('event.data.x in ["a", -1.5e2, true, false, null]');
    expect(parsed.ok && parsed.filter.any[0]?.all[0]?.values).toEqual([
      'a',
      -150,
      true,
      false,
      null,
    ]);
  });

  it.each([
    ['', 'the filter is empty'],
    ['event.data.channel = "WhatsApp"', 'use == to compare'],
    ['event.data.channel === "WhatsApp"', 'expected a value'],
    ['data.channel == "x"', 'paths start with event, not "data"'],
    ['steps["A"].x == "x"', 'paths start with event, not "steps"'],
    ['event.data.channel == WhatsApp', 'expected a value'],
    ["event.data.channel == 'WhatsApp'", 'use double quotes'],
    ['event.data.channel == "WhatsApp', 'unclosed string'],
    ['(event.data.a == 1)', 'expected a path'],
    ['event.data.a == 1 && (event.data.b == 2)', 'expected a path'],
    ['event.data.a == 1 )', 'parentheses are not supported'],
    ['event.data.a == 1 and event.data.b == 2', 'expected && or ||'],
    ['event.data.a == 1 &&', 'expected a comparison at the end'],
    ['event.data.a ==', 'expected a value at the end'],
    ['event.data.a in "x"', 'expected "[" after in'],
    ['event.data.a in []', 'expected a value'],
    ['event.data.a in ["x" "y"]', 'expected "," or "]"'],
    ['event.data.a > 1', 'expected ==, != or in'],
    ['event.data.a == 01', 'expected a value'],
    ['event.data.a == 1e999', 'number out of range'],
    ['event.data.a == truex', 'expected a value'],
    ['event.date.a == 1', 'event has no field date'],
    ['event.data.__proto__ == 1', 'not allowed'],
  ])('refuses %s', (src, detail) => {
    const parsed = parseFilter(src);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.detail).toContain(detail);
  });

  it('enforces size limits', () => {
    expect(parseFilter(`event.id == "${'x'.repeat(FILTER_LIMITS.maxLength)}"`).ok).toBe(false);
    const many = Array.from(
      { length: FILTER_LIMITS.maxComparisons + 1 },
      () => 'event.hop == 0',
    ).join(' && ');
    expect(parseFilter(many).ok).toBe(false);
    const list = Array.from({ length: FILTER_LIMITS.maxListItems + 1 }, (_, i) => String(i)).join(
      ',',
    );
    expect(parseFilter(`event.hop in [${list}]`).ok).toBe(false);
  });

  it('formats the D-14 error copy', () => {
    expect(filterErrorMessage('the filter is empty')).toBe(
      "Filter can't be read: the filter is empty",
    );
  });
});

describe('evaluateFilter', () => {
  it('matches equality and inequality on strings', () => {
    expect(matches('event.data.channel == "WhatsApp"')).toBe(true);
    expect(matches('event.data.channel == "SMS"')).toBe(false);
    expect(matches('event.data.channel != "SMS"')).toBe(true);
  });

  it('compares numbers, booleans and null strictly', () => {
    expect(matches('event.data.count == 3')).toBe(true);
    expect(matches('event.data.count == 3.0')).toBe(true);
    expect(matches('event.data.count == "3"')).toBe(false);
    expect(matches('event.data.vip == true')).toBe(true);
    expect(matches('event.data.vip == "true"')).toBe(false);
    expect(matches('event.data.none == null')).toBe(true);
  });

  it('treats a missing path as null', () => {
    expect(matches('event.data.missing == null')).toBe(true);
    expect(matches('event.data.missing != "x"')).toBe(true);
    expect(matches('event.data.missing == "x"')).toBe(false);
    expect(matches('event.data.channel.deeper == null')).toBe(true);
  });

  it('never matches objects or arrays', () => {
    expect(matches('event.data.nested == null')).toBe(false);
    expect(matches('event.data.nested != "x"')).toBe(true);
    expect(matches('event.data.list in ["a"]')).toBe(false);
  });

  it('checks list membership', () => {
    expect(matches('event.data.channel in ["SMS", "WhatsApp"]')).toBe(true);
    expect(matches('event.data.channel in ["SMS", "Email"]')).toBe(false);
    expect(matches('event.data.missing in [null]')).toBe(true);
  });

  it('reads envelope fields and bracketed keys', () => {
    expect(matches('event.name == "guest.message.received" && event.hop == 0')).toBe(true);
    expect(matches('event.data["first name"] == "Amelia"')).toBe(true);
    expect(matches('event.data.nested.city == "London"')).toBe(true);
  });

  it('applies && before ||', () => {
    // false || (true && true)
    expect(matches('event.data.count == 1 || event.data.vip == true && event.hop == 0')).toBe(true);
    // (true && false) || false
    expect(matches('event.data.vip == true && event.hop == 1 || event.data.count == 1')).toBe(
      false,
    );
  });

  it('evaluates a parsed filter directly', () => {
    const parsed = parseFilter('event.test == false');
    if (!parsed.ok) throw new Error(parsed.detail);
    expect(evaluateFilter(parsed.filter, event)).toBe(true);
    expect(evaluateFilter(parsed.filter, { ...event, test: true })).toBe(false);
  });
});

describe('matchesTriggerFilter', () => {
  it('passes every event when the filter is absent or blank', () => {
    expect(matchesTriggerFilter(undefined, event)).toBe(true);
    expect(matchesTriggerFilter('  ', event)).toBe(true);
  });

  it('throws on an unreadable filter', () => {
    expect(() => matchesTriggerFilter('event.data.x = 1', event)).toThrow("Filter can't be read");
  });
});
