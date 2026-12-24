import { describe, expect, it } from 'vitest';
import { DEFAULT_FLOW_SETTINGS, flowDefinitionSchema, jevConfigSchema, jevPortsOf } from './flow';
import { isPortOf } from './flow-graph';
import { validateFlow } from './flow-validate';
import { evaluateJevRules, jevRulesSchema, planJevQuestions } from './jev';
import {
  JEV_API_LIMITS,
  jevAskResponseSchema,
  jevCostMicroPence,
  jevQuestionsSchema,
  jevStatePayload,
  parseJevAskArgs,
  toJevAnswer,
} from './jev-api';

const urgent = {
  name: 'is_urgent',
  question: { type: 'noul', instructions: 'Is {{ event.data.topic }} urgent?' },
  test: { kind: 'noul', answer: 'yes', atLeast: 0.7 },
} as const;
const department = {
  name: 'department',
  question: {
    type: 'choice',
    criteria: { billing: 'Money questions', rooms: 'Room questions' },
  },
  test: { kind: 'choice', options: ['billing'], minConfidence: 0.6 },
} as const;

const rule = (id: string, extra: Record<string, unknown>) => ({
  id,
  name: `Rule ${id}`,
  match: 'all',
  conditions: [],
  action: { kind: 'nothing' },
  ...extra,
});

describe('Jev API shapes (D-309)', () => {
  it('prices input tokens at 3,360 micro-pence per 1,000, rounded up, output free', () => {
    expect(jevCostMicroPence(1000)).toBe(3360);
    expect(jevCostMicroPence(1)).toBe(4);
    expect(jevCostMicroPence(0)).toBe(0);
    // USD 42 per billion at 1 USD = GBP 0.80 is GBP 33.60 per billion: 3,360,000,000 micro-pence.
    expect(jevCostMicroPence(1_000_000_000)).toBe(3_360_000_000);
  });

  it('accepts noul, choice and score questions and refuses box and bad names', () => {
    expect(
      jevQuestionsSchema.safeParse({
        ok: { type: 'noul' },
        pick: { type: 'choice', criteria: { a: 'A' } },
        level: { type: 'score', criteria: ['low', 'high'] },
      }).success,
    ).toBe(true);
    expect(jevQuestionsSchema.safeParse({ img: { type: 'box' } }).success).toBe(false);
    expect(jevQuestionsSchema.safeParse({ 'Bad-Name': { type: 'noul' } }).success).toBe(false);
    expect(jevQuestionsSchema.safeParse({}).success).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: JEV_API_LIMITS.questionsMax + 1 }, (_, i) => [
        `q${i}`,
        { type: 'noul' },
      ]),
    );
    expect(jevQuestionsSchema.safeParse(many).success).toBe(false);
  });

  it('reads answers of each type and keeps type, value and confidence only', () => {
    const parsed = jevAskResponseSchema.parse({
      model: 'jev-1.14.0',
      answers: {
        a: { type: 'noul', noul: 0.8 },
        b: { type: 'choice', choice: 'rooms', confidence: 0.9, probabilities: { rooms: 0.9 } },
        c: { type: 'score', score: 3, confidence: 0.55, legend: ['x'], probabilities: [0.1] },
      },
      usage: { input_tokens: 120, output_tokens: 3 },
    });
    expect(toJevAnswer(parsed.answers.a as never)).toEqual({
      type: 'noul',
      noul: 0.8,
      confidence: 0.8,
    });
    expect(toJevAnswer(parsed.answers.b as never)).toEqual({
      type: 'choice',
      choice: 'rooms',
      confidence: 0.9,
    });
    expect(toJevAnswer(parsed.answers.c as never)).toEqual({
      type: 'score',
      score: 3,
      confidence: 0.55,
    });
  });

  it('refuses a state that is empty or too large', () => {
    expect(jevStatePayload({ a: 1 }).ok).toBe(true);
    expect(jevStatePayload('').ok).toBe(false);
    expect(jevStatePayload(null).ok).toBe(false);
    expect(jevStatePayload('x'.repeat(JEV_API_LIMITS.stateCharsMax + 1)).ok).toBe(false);
  });

  it('reads Ask Jev arguments, turning JSON text into JSON', () => {
    const ok = parseJevAskArgs({ state: '{"a":1}', questions: { yes: { type: 'noul' } } });
    expect(ok).toEqual({ ok: true, state: { a: 1 }, questions: { yes: { type: 'noul' } } });
    expect(parseJevAskArgs({ state: 'plain words', questions: { y: { type: 'noul' } } }).ok).toBe(
      true,
    );
    expect(parseJevAskArgs({ state: 'x', questions: {} }).ok).toBe(false);
  });
});

describe('Jev question conditions in decision agents (D-309)', () => {
  it('validates tests against the question type and options', () => {
    expect(
      jevRulesSchema.safeParse({ rules: [rule('a', { questions: [urgent] })], otherwise: null })
        .success,
    ).toBe(true);
    const wrong = { ...department, test: { kind: 'choice', options: ['spa'] } };
    expect(
      jevRulesSchema.safeParse({ rules: [rule('a', { questions: [wrong] })], otherwise: null })
        .success,
    ).toBe(false);
    const mismatch = { ...urgent, test: { kind: 'score', op: 'atLeast', value: 1 } };
    expect(
      jevRulesSchema.safeParse({ rules: [rule('a', { questions: [mismatch] })], otherwise: null })
        .success,
    ).toBe(false);
  });

  it('refuses one name for two different questions, and more than 10 distinct questions', () => {
    const other = { ...urgent, question: { type: 'noul' } };
    expect(
      jevRulesSchema.safeParse({
        rules: [rule('a', { questions: [urgent] }), rule('b', { questions: [other] })],
        otherwise: null,
      }).success,
    ).toBe(false);
    // The same question in two rules is one question.
    expect(
      jevRulesSchema.safeParse({
        rules: [rule('a', { questions: [urgent] }), rule('b', { questions: [urgent] })],
        otherwise: null,
      }).success,
    ).toBe(true);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ ...urgent, name: `q${i}` }));
    expect(
      jevRulesSchema.safeParse({
        rules: [
          rule('a', { questions: eleven.slice(0, 6) }),
          rule('b', { questions: eleven.slice(6) }),
        ],
        otherwise: null,
      }).success,
    ).toBe(false);
  });

  const rules = jevRulesSchema.parse({
    rules: [
      // Free check fails: its question is never asked.
      rule('vip', {
        conditions: [{ field: 'tier', op: 'eq', value: 'vip' }],
        questions: [department],
        action: { kind: 'reply', text: 'VIP' },
      }),
      // Free check holds: depends on Jev.
      rule('urgent', {
        conditions: [{ field: 'topic', op: 'exists' }],
        questions: [urgent],
        action: { kind: 'reply', text: 'Urgent' },
      }),
      // Matches on free checks alone: the walk stops here.
      rule('fallback', {
        conditions: [{ field: 'topic', op: 'exists' }],
        action: { kind: 'reply', text: 'Normal' },
      }),
      rule('never', { questions: [{ ...urgent, name: 'never_asked' }] }),
    ],
    otherwise: null,
  });
  const event = { name: 'guest.message.received', data: { topic: 'leak', tier: 'standard' } };

  it('plans only the questions the first match may need, in one batch', () => {
    expect(planJevQuestions(rules, event).map((q) => q.name)).toEqual(['is_urgent']);
  });

  it('plans nothing when a free check decides first', () => {
    const vip = { ...event, data: { ...event.data, tier: 'vip' } };
    // VIP rule needs Jev; then urgent; fallback stops the walk.
    expect(planJevQuestions(rules, vip).map((q) => q.name)).toEqual(['department', 'is_urgent']);
    const any = jevRulesSchema.parse({
      rules: [
        rule('a', {
          match: 'any',
          conditions: [{ field: 'topic', op: 'exists' }],
          questions: [urgent],
        }),
      ],
      otherwise: null,
    });
    expect(planJevQuestions(any, event)).toEqual([]);
  });

  it('decides with the answers: thresholds, options and missing answers', () => {
    const yes = evaluateJevRules(rules, event, {
      answers: { is_urgent: { type: 'noul', noul: 0.75, confidence: 0.75 } },
    });
    expect(yes.match.ruleId).toBe('urgent');
    const no = evaluateJevRules(rules, event, {
      answers: { is_urgent: { type: 'noul', noul: 0.6, confidence: 0.6 } },
    });
    expect(no.match.ruleId).toBe('fallback');
    const none = evaluateJevRules(rules, event);
    expect(none.match.ruleId).toBe('fallback');
    expect(none.match.warnings).toContain('Jev was not asked is_urgent');
  });
});

describe('Jev decision flow step (D-309)', () => {
  const cfg = {
    state: '{{ event.data }}',
    questions: [
      { name: 'is_urgent', type: 'noul' },
      { name: 'department', type: 'choice', criteria: { billing: 'Money', rooms: 'Rooms' } },
      { name: 'severity', type: 'score', criteria: ['low', 'mid', 'high'] },
    ],
  };

  it('has out without a router, yes and no for yes or no, one port per option plus other', () => {
    expect(jevPortsOf(cfg)).toEqual(['out']);
    expect(jevPortsOf({ ...cfg, router: { question: 'is_urgent' } })).toEqual(['yes', 'no']);
    expect(jevPortsOf({ ...cfg, router: { question: 'department' } })).toEqual([
      'choice:billing',
      'choice:rooms',
      'other',
    ]);
    expect(isPortOf('jev', 'choice:billing')).toBe(true);
    expect(isPortOf('condition', 'yes')).toBe(false);
  });

  it('refuses a score router, an unknown router and repeated names', () => {
    expect(jevConfigSchema.safeParse(cfg).success).toBe(true);
    expect(jevConfigSchema.safeParse({ ...cfg, router: { question: 'severity' } }).success).toBe(
      false,
    );
    expect(jevConfigSchema.safeParse({ ...cfg, router: { question: 'nope' } }).success).toBe(false);
    expect(
      jevConfigSchema.safeParse({ ...cfg, questions: [cfg.questions[0], cfg.questions[0]] })
        .success,
    ).toBe(false);
    expect(jevConfigSchema.safeParse({ ...cfg, questions: [] }).success).toBe(false);
  });

  const definition = (port: string, router?: string) => ({
    schemaVersion: 1,
    trigger: { kind: 'event', name: 'guest.message.received' },
    settings: { ...DEFAULT_FLOW_SETTINGS },
    nodes: [
      {
        id: 't',
        type: 'trigger',
        name: 'Trigger',
        x: 0,
        y: 0,
        cfg: { kind: 'event', name: 'guest.message.received' },
      },
      {
        id: 'j',
        type: 'jev',
        name: 'Ask Jev',
        x: 0,
        y: 100,
        cfg: { ...cfg, ...(router ? { router: { question: router } } : {}) },
      },
      {
        id: 'e',
        type: 'emit',
        name: 'Emit',
        x: 0,
        y: 200,
        cfg: { event: 'guest.reply.requested' },
      },
    ],
    edges: [
      { id: 't-j-out', from: 't', to: 'j', port: 'out' },
      { id: `j-e-${port}`, from: 'j', to: 'e', port },
    ],
  });

  it('checks connections against the router', () => {
    expect(flowDefinitionSchema.safeParse(definition('choice:rooms', 'department')).success).toBe(
      true,
    );
    expect(flowDefinitionSchema.safeParse(definition('yes', 'is_urgent')).success).toBe(true);
    const wrong = validateFlow(definition('yes', 'department'));
    expect(wrong.errors.map((e) => e.code)).toContain('invalid_port');
    expect(flowDefinitionSchema.safeParse(definition('choice:Bad')).success).toBe(false);
  });

  it('refuses to publish while Jev is not set up', () => {
    const result = validateFlow(definition('out'), {
      approvalTier: 'high',
      agents: new Map(),
      contractsById: new Map(),
      contractsByName: new Map(),
      knowledgeSourceIds: new Set(),
      webhookEvents: new Set(['guest.message.received']),
      jevReady: false,
    });
    expect(result.errors.map((e) => e.code)).toContain('jev_not_set_up');
  });
});
