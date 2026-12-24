import { describe, expect, it } from 'vitest';
import {
  evaluateJevRules,
  type JevRule,
  type JevRules,
  jevConditionSchema,
  jevMatchLabel,
  jevRuleContracts,
  jevRuleEvents,
  jevRulesSchema,
  patternProblem,
  readJevRules,
  renderJevAction,
} from './jev';

const rule = (over: Partial<JevRule> & Pick<JevRule, 'id'>): JevRule => ({
  name: over.id,
  match: 'all',
  conditions: [],
  action: { kind: 'nothing' },
  ...over,
});

const event = (data: Record<string, unknown>, name = 'guest.message.received') => ({
  name,
  data,
});

describe('patternProblem (D-258)', () => {
  it.each([
    '^late',
    'check ?out',
    '^\\d{4}-\\d{2}-\\d{2}$',
    '^[A-Z]{2}\\d{6}[A-Z]?$',
    '(late|early) check-?in',
    '^(?:room|unit) \\d+$',
    '(\\d{3}-)+',
    '\\p{L}+',
  ])('accepts %s', (pattern) => {
    expect(patternProblem(pattern)).toBeNull();
  });

  it.each([
    ['', 'write a pattern'],
    ['(a+)+$', 'repeated group'],
    ['(a|aa)*', 'repeated group'],
    ['(\\w+\\s?)*$', 'repeated group'],
    ['(.*a){5}', 'repeated group'],
    ['(a)\\1', 'backreferences'],
    ['(?<x>a)\\k<x>', 'backreferences'],
    ['a(?=b)', 'lookahead'],
    ['(?<!a)b', 'lookbehind'],
    ['a{1,1000}', 'repetition bounds'],
    ['a*b*c*d*', 'without a limit'],
    ['[a-', 'not a valid regular expression'],
    ['x'.repeat(201), 'at most 200'],
  ])('refuses %s', (pattern, why) => {
    expect(patternProblem(pattern)).toContain(why);
  });

  it('ignores quantifier characters inside classes and escapes', () => {
    expect(patternProblem('([*+?]x)+')).toBeNull();
    expect(patternProblem('(\\+x)+')).toBeNull();
  });
});

describe('jevConditionSchema', () => {
  it('needs a readable field and a value fit for the operator', () => {
    expect(jevConditionSchema.safeParse({ field: '', op: 'eq', value: 'x' }).success).toBe(false);
    expect(jevConditionSchema.safeParse({ field: 'a..b', op: 'eq', value: 'x' }).success).toBe(
      false,
    );
    expect(jevConditionSchema.safeParse({ field: 'tier', op: 'eq', value: '' }).success).toBe(
      false,
    );
    expect(jevConditionSchema.safeParse({ field: 'tier', op: 'in', value: 'gold' }).success).toBe(
      false,
    );
    expect(jevConditionSchema.safeParse({ field: 'tier', op: 'exists', value: 'x' }).success).toBe(
      false,
    );
    expect(jevConditionSchema.safeParse({ field: 'tier', op: 'exists' }).success).toBe(true);
    expect(
      jevConditionSchema.safeParse({ field: 'guest.tier', op: 'in', value: ['gold', 'vip'] })
        .success,
    ).toBe(true);
    const unsafe = jevConditionSchema.safeParse({ field: 'm', op: 'matches', value: '(a+)+' });
    expect(unsafe.success).toBe(false);
    expect(unsafe.error?.issues[0]?.message).toMatch(/^Pattern can't be used/);
  });
});

describe('jevRulesSchema', () => {
  it('accepts a full rule set and refuses duplicate rule IDs', () => {
    const rules: JevRules = {
      rules: [
        rule({
          id: 'late',
          name: 'Late checkout',
          event: 'guest.message.received',
          match: 'any',
          conditions: [{ field: 'message', op: 'contains', value: 'late', ignoreCase: true }],
          action: { kind: 'reply', text: 'Hi {{ event.data.guestName }}, checkout is 11am.' },
        }),
        rule({
          id: 'refund',
          action: {
            kind: 'contract',
            contract: 'refund.requested',
            fields: { reservationId: '{{ event.data.reservationId }}', note: '' },
          },
        }),
      ],
      otherwise: { kind: 'nothing' },
    };
    expect(jevRulesSchema.parse(rules)).toEqual(rules);
    const dup = jevRulesSchema.safeParse({ ...rules, rules: [rules.rules[0], rules.rules[0]] });
    expect(dup.success).toBe(false);
    expect(dup.error?.issues[0]?.path).toEqual(['rules', 1, 'id']);
  });

  it('refuses templates that read anything but event, and an empty reply', () => {
    const steps = jevRulesSchema.safeParse({
      rules: [rule({ id: 'a', action: { kind: 'reply', text: '{{ run.id }}' } })],
      otherwise: null,
    });
    expect(steps.success).toBe(false);
    expect(steps.error?.issues[0]?.message).toMatch(/paths start with event/);
    const empty = jevRulesSchema.safeParse({
      rules: [rule({ id: 'a', action: { kind: 'reply', text: '  ' } })],
      otherwise: null,
    });
    expect(empty.success).toBe(false);
  });

  it('caps the rules at 50', () => {
    const many = Array.from({ length: 51 }, (_, i) => rule({ id: `r${i}` }));
    expect(jevRulesSchema.safeParse({ rules: many, otherwise: null }).success).toBe(false);
  });

  it('reads stored rules that do not parse as none', () => {
    expect(readJevRules({ rules: 'nope' })).toEqual({ rules: [], otherwise: null });
  });
});

describe('evaluateJevRules (D-256)', () => {
  const rules: JevRules = {
    rules: [
      rule({
        id: 'vip',
        name: 'VIP',
        conditions: [
          { field: 'guest.tier', op: 'in', value: ['gold', 'vip'], ignoreCase: true },
          { field: 'nights', op: 'neq', value: '1' },
        ],
        action: { kind: 'reply', text: 'Welcome back' },
      }),
      rule({
        id: 'late',
        name: 'Late checkout',
        event: 'guest.message.received',
        match: 'any',
        conditions: [
          { field: 'message', op: 'contains', value: 'LATE', ignoreCase: true },
          { field: 'message', op: 'matches', value: '^check ?out' },
        ],
        action: { kind: 'contract', contract: 'checkout.late_requested', fields: {} },
      }),
      rule({
        id: 'tags',
        event: 'booking.created',
        conditions: [{ field: 'tags', op: 'contains', value: 'pet' }],
        action: { kind: 'nothing' },
      }),
    ],
    otherwise: { kind: 'reply', text: 'Thanks, the team will reply.' },
  };

  it('picks the first matching rule in order', () => {
    const out = evaluateJevRules(
      rules,
      event({ guest: { tier: 'VIP' }, nights: 3, message: 'late' }),
    );
    expect(out.match).toMatchObject({ ruleId: 'vip', position: 1, name: 'VIP', otherwise: false });
    expect(out.action).toEqual({ kind: 'reply', text: 'Welcome back' });
  });

  it('matches all or any of the conditions', () => {
    // nights == 1 fails the second "all" condition, so rule 2 decides through its "any".
    const out = evaluateJevRules(
      rules,
      event({ guest: { tier: 'gold' }, nights: 1, message: 'checkout please' }),
    );
    expect(out.match).toMatchObject({ ruleId: 'late', position: 2, action: 'contract' });
  });

  it('honours the rule event and reads arrays with contains', () => {
    expect(
      evaluateJevRules(rules, event({ tags: ['pet', 'late'] }, 'booking.created')).match,
    ).toMatchObject({ ruleId: 'tags', position: 3, action: 'nothing' });
    // Same data on another event: rule 3 does not apply.
    expect(evaluateJevRules(rules, event({ tags: ['pet'] })).match.otherwise).toBe(true);
  });

  it('falls back to the otherwise rule, then to nothing', () => {
    const otherwise = evaluateJevRules(rules, event({ message: 'hello' }));
    expect(otherwise.match).toEqual({
      ruleId: null,
      position: null,
      name: null,
      otherwise: true,
      action: 'reply',
      warnings: [],
    });
    expect(jevMatchLabel(otherwise.match)).toBe('Otherwise');
    const none = evaluateJevRules({ ...rules, otherwise: null }, event({ message: 'hello' }));
    expect(none.action).toBeNull();
    expect(none.match.otherwise).toBe(false);
    expect(jevMatchLabel(none.match)).toBe('No rule matched');
  });

  it('compares numbers and booleans as text, and treats objects as no value', () => {
    const one = (condition: JevRule['conditions'][number], data: Record<string, unknown>) =>
      evaluateJevRules(
        { rules: [rule({ id: 'x', conditions: [condition] })], otherwise: null },
        event(data),
      ).match.ruleId === 'x';
    expect(one({ field: 'n', op: 'eq', value: '2' }, { n: 2 })).toBe(true);
    expect(one({ field: 'b', op: 'eq', value: 'true' }, { b: true })).toBe(true);
    expect(one({ field: 'o', op: 'eq', value: '[object Object]' }, { o: {} })).toBe(false);
    expect(one({ field: 'o', op: 'neq', value: 'x' }, { o: {} })).toBe(true);
    expect(one({ field: 'missing', op: 'exists' }, {})).toBe(false);
    expect(one({ field: 'empty', op: 'exists' }, { empty: '' })).toBe(false);
    expect(one({ field: 'zero', op: 'exists' }, { zero: 0 })).toBe(true);
    expect(
      one({ field: 'items[1].sku', op: 'eq', value: 'B' }, { items: [{ sku: 'A' }, { sku: 'B' }] }),
    ).toBe(true);
    // Never walks prototypes.
    expect(one({ field: 'toString', op: 'exists' }, {})).toBe(false);
  });

  it('counts a pattern the test stops as not matching, with a warning naming the field', () => {
    const out = evaluateJevRules(
      {
        rules: [rule({ id: 'p', conditions: [{ field: 'message', op: 'matches', value: '^a' }] })],
        otherwise: null,
      },
      event({ message: 'abc' }),
      { test: () => null },
    );
    expect(out.action).toBeNull();
    expect(out.match.warnings).toEqual(['pattern took too long on data.message']);
  });

  it('tests patterns against at most 1,000 characters', () => {
    const seen: string[] = [];
    evaluateJevRules(
      {
        rules: [rule({ id: 'p', conditions: [{ field: 'm', op: 'matches', value: 'z$' }] })],
        otherwise: null,
      },
      event({ m: `${'a'.repeat(5000)}z` }),
      {
        test: (pattern, text) => {
          seen.push(text);
          return pattern.test(text);
        },
      },
    );
    expect(seen[0]).toHaveLength(1000);
  });
});

describe('renderJevAction', () => {
  const evt = { name: 'guest.message.received', data: { guestName: 'Sam', nights: 2, room: null } };

  it('renders a reply as text and names missing paths only', () => {
    const out = renderJevAction(
      {
        kind: 'reply',
        text: 'Hi {{ event.data.guestName }}, {{ event.data.nights }} nights. {{ event.data.nope }}',
      },
      evt,
    );
    expect(out).toEqual({
      kind: 'reply',
      text: 'Hi Sam, 2 nights.',
      warnings: [
        {
          code: 'missing_path',
          path: 'event.data.nope',
          message: 'event.data.nope was not found; used null instead.',
        },
      ],
    });
  });

  it('keeps a lone placeholder typed and leaves out blank fields', () => {
    const out = renderJevAction(
      {
        kind: 'contract',
        contract: 'stay.extended',
        fields: {
          nights: '{{ event.data.nights }}',
          note: 'For {{ event.data.guestName }}',
          blank: ' ',
        },
      },
      evt,
    );
    expect(out).toEqual({
      kind: 'contract',
      contract: 'stay.extended',
      data: { nights: 2, note: 'For Sam' },
      warnings: [],
    });
  });
});

describe('rule references', () => {
  it('lists the events and contracts the rules use', () => {
    const rules: JevRules = {
      rules: [
        rule({ id: 'a', name: 'A', event: 'x.y' }),
        rule({
          id: 'b',
          name: 'B',
          event: 'x.y',
          action: { kind: 'contract', contract: 'c.d', fields: {} },
        }),
      ],
      otherwise: { kind: 'contract', contract: 'e.f', fields: {} },
    };
    expect([...jevRuleEvents(rules)]).toEqual([['x.y', 'A']]);
    expect([...jevRuleContracts(rules)]).toEqual([
      ['c.d', 'B'],
      ['e.f', 'Otherwise'],
    ]);
  });
});
