// Jev decision agents (D-256, D-257, D-258, D-309). A decision agent subscribes to events like any
// agent and handles each one with ordered rules: the first rule whose event and conditions match
// decides the one action (reply with a template, call a granted contract with fields mapped from
// templates, or do nothing); an optional "otherwise" action runs when none matches.
//
// D-309: Jev is TypeSafe's decision model, an external service on the organisation's API key.
// A rule has free checks on `event.data` (no cost) and may also ask Jev questions (yes or no, one
// of a list, a score) with a test on each answer. Free checks are evaluated first, so Jev is only
// asked, and billed, when a rule still depends on its answer: `planJevQuestions` collects every
// question the first-match evaluation may need into one request, and `evaluateJevRules` decides
// with the answers.
//
// Everything here is pure and shared: the services in @weir/core parse their inputs with these
// schemas, the engine evaluates rules with `evaluateJevRules` and renders the action with
// `renderJevAction`, and the console builds the rules editor on the same types and copy.
// Conditions read `event.data` through the same path walker as flows (own properties of plain
// JSON values only); templates are the flow templates restricted to `event` (D-97).

import { z } from 'zod';
import { type AgentContractRef, type AgentStatus, agentVersionNoteSchema } from './agent';
import { EVENT_NAME_MAX_LENGTH, EVENT_NAME_PATTERN } from './event';
import { type DataPath, formatPath, lookupSegments, parsePath } from './flow-path';
import {
  parseTemplate,
  renderTemplate,
  renderTemplateText,
  type TemplateWarning,
} from './flow-template';
import {
  JEV_API_COPY,
  JEV_API_LIMITS,
  JEV_NAME_PATTERN,
  type JevAnswer,
  type JevQuestion,
  jevStoredAnswerSchema,
} from './jev-api';

/** What an agent is (D-257): a model-driven agent or a Jev decision agent. */
export const AGENT_KINDS = ['llm', 'jev'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

export const AGENT_KIND_LABELS: Readonly<Record<AgentKind, string>> = {
  llm: 'Agent',
  jev: 'Jev',
};

/** D-256, D-258 limits. */
export const JEV_LIMITS = {
  rulesMax: 50,
  conditionsMax: 10,
  ruleNameMax: 80,
  ruleIdMax: 40,
  fieldPathMax: 200,
  valueMax: 500,
  listValuesMax: 50,
  /** Characters of a regular expression (D-258). */
  patternMax: 200,
  /** Characters of a field value a regular expression is tested against (D-258). */
  patternInputMax: 1000,
  /** Repetition bounds a pattern may name, as in `a{1,100}` (D-258). */
  patternRepeatMax: 100,
  /** Unbounded repetitions (`*`, `+`, `{n,}`) in one pattern (D-258). */
  patternUnboundedMax: 3,
  /** As an LLM agent's reply (AGENT_TURN_LIMITS.replyChars). */
  replyMax: 4000,
  contractFieldsMax: 50,
  fieldTemplateMax: 2000,
  /** Warnings kept on a turn (paths and codes only, never values). */
  warningsMax: 20,
  /** Characters of one warning (a template path can be longer, so the engine cuts it). */
  warningChars: 300,
  /** D-309: Jev questions in one rule, and distinct questions in one decision agent. */
  questionsPerRuleMax: JEV_API_LIMITS.questionsMax,
  questionsMax: JEV_API_LIMITS.questionsMax,
} as const;

/** Condition operators, with their labels in the rules builder. */
export const JEV_OPS = ['eq', 'neq', 'contains', 'in', 'exists', 'matches'] as const;
export type JevOp = (typeof JEV_OPS)[number];

export const JEV_OP_LABELS: Readonly<Record<JevOp, string>> = {
  eq: 'equals',
  neq: 'does not equal',
  contains: 'contains',
  in: 'is one of',
  exists: 'has a value',
  matches: 'matches pattern',
};

export const JEV_ACTION_KINDS = ['reply', 'contract', 'nothing'] as const;
export type JevActionKind = (typeof JEV_ACTION_KINDS)[number];

export const JEV_ACTION_LABELS: Readonly<Record<JevActionKind, string>> = {
  reply: 'Reply',
  contract: 'Call a contract',
  nothing: 'Do nothing',
};

/** Copy for Jev inputs, outcomes and the console (British English, sentence case, no em dashes). */
export const JEV_COPY = {
  notFound: 'Decision agent not found.',
  ruleNameEmpty: 'Name the rule.',
  ruleNameLong: `Rule names can be at most ${JEV_LIMITS.ruleNameMax} characters.`,
  ruleIdInvalid: 'Rule IDs are letters, numbers, - and _.',
  ruleIdTaken: 'Each rule needs its own ID.',
  tooManyRules: `A decision agent can have at most ${JEV_LIMITS.rulesMax} rules.`,
  tooManyConditions: `A rule can have at most ${JEV_LIMITS.conditionsMax} conditions.`,
  fieldEmpty: 'Choose the data field to check.',
  fieldInvalid: (detail: string) => `Field can't be read: ${detail}`,
  valueEmpty: 'Set the value to compare with.',
  valueLong: `Values can be at most ${JEV_LIMITS.valueMax} characters.`,
  valuesEmpty: 'List the values to compare with.',
  tooManyValues: `A list can have at most ${JEV_LIMITS.listValuesMax} values.`,
  valueNotAllowed: 'This check takes no value.',
  patternInvalid: (detail: string) => `Pattern can't be used: ${detail}`,
  eventInvalid: 'The event must be a name like guest.message.received.',
  eventNotSubscribed: (event: string) =>
    `This decision agent does not listen to ${event}. Add it to Subscriptions first.`,
  replyEmpty: 'Write the reply.',
  replyLong: `Replies can be at most ${JEV_LIMITS.replyMax.toLocaleString('en-GB')} characters.`,
  templateInvalid: (label: string, detail: string) => `${label} can't be read: ${detail}`,
  contractMissing: 'Choose the contract to call.',
  contractNotGranted: (name: string) =>
    `${name} is not granted to this decision agent. Grant it in Access.`,
  contractFieldUnknown: (contract: string, field: string) => `${contract} has no field ${field}.`,
  contractFieldRequired: (contract: string, fields: string) =>
    `${contract} needs a value for ${fields}.`,
  tooManyFields: `A contract call can set at most ${JEV_LIMITS.contractFieldsMax} fields.`,
  unsubscribeUsed: (event: string, rule: string) =>
    `The rule “${rule}” uses ${event}. Change the rule before you stop listening to it.`,
  revokeUsed: (contract: string, rule: string) =>
    `The rule “${rule}” calls ${contract}. Change the rule before you revoke it.`,
  noKnowledge: 'A decision agent reads no knowledge. Remove the knowledge sources.',
  notInFlows: (name: string) =>
    `${name} is a decision agent. Decision agents cannot be used in flow agent steps. Use a Jev decision step, or choose an agent with a model.`,
  rulesSaved: 'Rules saved',
  noRuleMatched: 'No rule matched.',
  replyRenderedEmpty: 'The reply came out empty, so nothing was sent.',
  didNothing: (position: number | null) =>
    position === null
      ? 'The otherwise rule does nothing.'
      : `Rule ${position} matched and does nothing.`,
  emptyRules: 'No rules yet. Add one to decide what this decision agent does with each event.',
  emptyList: 'No decision agents yet',
  emptyListBody:
    "A decision agent follows rules you write. With Jev, TypeSafe's decision model, a rule can check the event's data for free and ask Jev typed questions, answered with a confidence. When a rule matches, it replies with a template or calls a granted contract. Jev is billed per input token on your TypeSafe key, and only asked when a rule needs it.",
  purposeDefault: 'No purpose written yet.',
  /** D-309. */
  tooManyQuestionsInRule: `A rule can ask at most ${JEV_API_LIMITS.questionsMax} Jev questions.`,
  tooManyQuestions: `A decision agent can ask at most ${JEV_API_LIMITS.questionsMax} different Jev questions.`,
  questionNameClash: (name: string) =>
    `Another rule asks a different question called ${name}. Use another name, or ask the same question.`,
  testMismatch: 'The test does not fit the question type.',
  testOptionUnknown: (option: string) => `${option} is not one of the question's options.`,
  testOptionsEmpty: 'Choose at least one option.',
  testScoreRange: (levels: number) => `Choose a level from 1 to ${levels}.`,
  questionUnanswered: (name: string) => `Jev did not answer ${name}`,
  questionSkipped: (name: string) => `Jev was not asked ${name}`,
} as const;

const trimmed = (schema: z.ZodString) =>
  z.preprocess((v) => (typeof v === 'string' ? v.trim() : v), schema);

const RULE_ID = /^[A-Za-z0-9_-]+$/;
const CONTRACT_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);

const jevEventName = z
  .string()
  .max(EVENT_NAME_MAX_LENGTH, JEV_COPY.eventInvalid)
  .regex(EVENT_NAME_PATTERN, JEV_COPY.eventInvalid);

/** A template that reads only `event` (D-256): `Hello {{ event.data.guestName }}`. */
export function jevTemplateProblem(source: string): string | null {
  const parsed = parseTemplate(source, ['event']);
  return parsed.ok ? null : parsed.detail;
}

const jevTemplate = (label: string, max: number, required?: string) =>
  z
    .string()
    .max(max, `${label} can be at most ${max.toLocaleString('en-GB')} characters.`)
    .superRefine((value, ctx) => {
      if (value.trim() === '') {
        if (required) ctx.addIssue({ code: 'custom', message: required });
        return;
      }
      const problem = jevTemplateProblem(value);
      if (problem)
        ctx.addIssue({ code: 'custom', message: JEV_COPY.templateInvalid(label, problem) });
    });

// ---------------------------------------------------------------------------------------------
// Regular expressions with safety limits (D-258)

/**
 * Why a pattern is refused, or null. Patterns are compiled with the `u` flag and must not use
 * backreferences, lookaround, a repeated group that itself repeats or holds alternatives (the
 * shapes that backtrack exponentially), repetition bounds above 100, or more than three unbounded
 * repetitions. The engine also stops a test that runs too long (D-258).
 */
export function patternProblem(pattern: string): string | null {
  if (pattern.length === 0) return 'write a pattern';
  if (pattern.length > JEV_LIMITS.patternMax) {
    return `a pattern can be at most ${JEV_LIMITS.patternMax} characters`;
  }
  try {
    new RegExp(pattern, 'u');
  } catch {
    return 'it is not a valid regular expression';
  }
  interface Frame {
    /** Holds a quantifier whose count can vary (`?`, `*`, `+`, `{n,m}`). */
    varies: boolean;
    alternates: boolean;
  }
  const stack: Frame[] = [{ varies: false, alternates: false }];
  const top = () => stack[stack.length - 1] as Frame;
  let unbounded = 0;
  let i = 0;
  /** Reads a quantifier at `i`; a string is a refusal. */
  const quantifier = ():
    | { repeats: boolean; varies: boolean; unbounded: boolean; length: number }
    | string
    | null => {
    const ch = pattern[i];
    let q: { repeats: boolean; varies: boolean; unbounded: boolean; length: number };
    if (ch === '*' || ch === '+') {
      q = { repeats: true, varies: true, unbounded: true, length: 1 };
    } else if (ch === '?') {
      q = { repeats: false, varies: true, unbounded: false, length: 1 };
    } else if (ch === '{') {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (!match) return null;
      const min = Number(match[1]);
      const upper = match[3] === '' ? Number.POSITIVE_INFINITY : Number(match[3]);
      const max = match[2] === undefined ? min : upper;
      const limit = JEV_LIMITS.patternRepeatMax;
      if (min > limit || (Number.isFinite(max) && max > limit)) {
        return `repetition bounds can be at most ${limit}`;
      }
      q = {
        repeats: max > 1,
        varies: max !== min,
        unbounded: !Number.isFinite(max),
        length: match[0].length,
      };
    } else {
      return null;
    }
    // A lazy marker belongs to the quantifier.
    if (pattern[i + q.length] === '?') q.length += 1;
    return q;
  };
  /** After an atom (a group when `group` is given): checks the quantifier that follows it. */
  const afterAtom = (group: Frame | null): string | null => {
    const q = quantifier();
    if (typeof q === 'string') return q;
    if (!q) return null;
    i += q.length;
    if (q.unbounded) {
      unbounded += 1;
      if (unbounded > JEV_LIMITS.patternUnboundedMax) {
        return `a pattern can repeat without a limit at most ${JEV_LIMITS.patternUnboundedMax} times`;
      }
    }
    if (q.repeats && group && (group.varies || group.alternates)) {
      return 'a repeated group cannot hold a varying repetition or alternatives';
    }
    if (q.varies) top().varies = true;
    return null;
  };
  while (i < pattern.length) {
    const ch = pattern[i] as string;
    if (ch === '\\') {
      const next = pattern[i + 1] ?? '';
      if (/[1-9]/.test(next) || next === 'k') return 'backreferences are not allowed';
      // `\u{...}`, `\p{...}` and `\x..` escapes are one atom.
      const braced = /^\\[upP]\{[^}]*\}/.exec(pattern.slice(i));
      i += braced ? braced[0].length : 2;
      const problem = afterAtom(null);
      if (problem) return problem;
      continue;
    }
    if (ch === '[') {
      i += 1;
      if (pattern[i] === '^') i += 1;
      if (pattern[i] === ']') i += 1;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      i += 1;
      const problem = afterAtom(null);
      if (problem) return problem;
      continue;
    }
    if (ch === '(') {
      if (pattern.startsWith('(?=', i) || pattern.startsWith('(?!', i)) {
        return 'lookahead is not allowed';
      }
      if (pattern.startsWith('(?<=', i) || pattern.startsWith('(?<!', i)) {
        return 'lookbehind is not allowed';
      }
      if (pattern.startsWith('(?:', i)) i += 3;
      else if (pattern.startsWith('(?<', i)) i = pattern.indexOf('>', i) + 1;
      else i += 1;
      stack.push({ varies: false, alternates: false });
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop() as Frame;
      i += 1;
      const problem = afterAtom(frame);
      if (problem) return problem;
      const parent = top();
      parent.varies ||= frame.varies;
      parent.alternates ||= frame.alternates;
      continue;
    }
    if (ch === '|') {
      top().alternates = true;
      i += 1;
      continue;
    }
    i += 1;
    if (ch !== '^' && ch !== '$') {
      const problem = afterAtom(null);
      if (problem) return problem;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Rules

const valueString = z.string().max(JEV_LIMITS.valueMax, JEV_COPY.valueLong);

/** One condition on a field of `event.data` (D-256). */
export const jevConditionSchema = z
  .strictObject({
    /** A path inside the event's data, as `priority` or `guest.tier` or `items[0].sku`. */
    field: z.string().max(JEV_LIMITS.fieldPathMax),
    op: z.enum(JEV_OPS),
    /** One value; a list for `in`; absent for `exists`. */
    value: z.union([valueString, z.array(valueString)]).optional(),
    /** Compare text without regard to case. */
    ignoreCase: z.boolean().optional(),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.field.trim() === '') {
      ctx.addIssue({ code: 'custom', path: ['field'], message: JEV_COPY.fieldEmpty });
    } else {
      const parsed = parsePath(cfg.field);
      if (!parsed.ok) {
        ctx.addIssue({
          code: 'custom',
          path: ['field'],
          message: JEV_COPY.fieldInvalid(parsed.detail),
        });
      }
    }
    if (cfg.op === 'exists') {
      if (cfg.value !== undefined && cfg.value !== '') {
        ctx.addIssue({ code: 'custom', path: ['value'], message: JEV_COPY.valueNotAllowed });
      }
      return;
    }
    if (cfg.op === 'in') {
      if (!Array.isArray(cfg.value) || cfg.value.length === 0 || cfg.value.some((v) => v === '')) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: JEV_COPY.valuesEmpty });
      } else if (cfg.value.length > JEV_LIMITS.listValuesMax) {
        ctx.addIssue({ code: 'custom', path: ['value'], message: JEV_COPY.tooManyValues });
      }
      return;
    }
    if (typeof cfg.value !== 'string' || cfg.value === '') {
      ctx.addIssue({ code: 'custom', path: ['value'], message: JEV_COPY.valueEmpty });
      return;
    }
    if (cfg.op === 'matches') {
      const problem = patternProblem(cfg.value);
      if (problem) {
        ctx.addIssue({
          code: 'custom',
          path: ['value'],
          message: JEV_COPY.patternInvalid(problem),
        });
      }
    }
  });
export type JevCondition = z.infer<typeof jevConditionSchema>;

/** What a rule does (D-256): one action. */
export const jevActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('reply'),
    /** A template reading `event`, sent to the conversation as an LLM agent's reply is. */
    text: jevTemplate('Reply', JEV_LIMITS.replyMax, JEV_COPY.replyEmpty),
  }),
  z.strictObject({
    kind: z.literal('contract'),
    contract: z.string().min(1, JEV_COPY.contractMissing).pipe(jevEventName),
    /** Contract field name to a template; blank templates are left out of the call. */
    fields: z
      .record(
        z
          .string()
          .regex(CONTRACT_FIELD, 'Field names are letters, numbers and _.')
          .refine((name) => !RESERVED_FIELDS.has(name), 'This field name is reserved.'),
        jevTemplate('Field value', JEV_LIMITS.fieldTemplateMax),
      )
      .refine(
        (fields) => Object.keys(fields).length <= JEV_LIMITS.contractFieldsMax,
        JEV_COPY.tooManyFields,
      ),
  }),
  z.strictObject({ kind: z.literal('nothing') }),
]);
export type JevAction = z.infer<typeof jevActionSchema>;

// ---------------------------------------------------------------------------------------------
// Jev questions (D-309)

const probability = z.number().min(0).max(1);
const jevName = (copy: string) =>
  z.string().min(1, copy).max(JEV_API_LIMITS.questionNameMax, copy).regex(JEV_NAME_PATTERN, copy);
const criterionText = z
  .string()
  .trim()
  .min(1, JEV_API_COPY.criterionEmpty)
  .max(JEV_API_LIMITS.criterionMax, JEV_API_COPY.criterionLong);
const questionInstructions = jevTemplate('Instructions', JEV_API_LIMITS.instructionsMax);

/**
 * A question a rule asks Jev. Instructions are a template reading `event` (D-97), rendered before
 * the request; the criteria are plain text.
 */
export const jevRuleQuestionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('noul'),
    instructions: questionInstructions.optional(),
    criteria: z.strictObject({ true: criterionText, false: criterionText }).optional(),
  }),
  z.strictObject({
    type: z.literal('choice'),
    instructions: questionInstructions.optional(),
    criteria: z
      .record(jevName(JEV_API_COPY.optionName), criterionText)
      .refine((c) => Object.keys(c).length >= 1, JEV_API_COPY.optionsEmpty)
      .refine(
        (c) => Object.keys(c).length <= JEV_API_LIMITS.choiceOptionsMax,
        JEV_API_COPY.tooManyOptions,
      ),
  }),
  z.strictObject({
    type: z.literal('score'),
    instructions: questionInstructions.optional(),
    criteria: z
      .array(criterionText)
      .min(2, JEV_API_COPY.levelsEmpty)
      .max(JEV_API_LIMITS.scoreLevelsMax, JEV_API_COPY.tooManyLevels),
  }),
]);
export type JevRuleQuestion = z.infer<typeof jevRuleQuestionSchema>;

/**
 * The test on an answer: yes or no with a probability threshold (default 0.5); the choice is one
 * of the selected options, optionally with a minimum confidence; the score (1-based level) is at
 * least or at most a level.
 */
export const jevAnswerTestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('noul'),
    answer: z.enum(['yes', 'no']),
    atLeast: probability,
  }),
  z.strictObject({
    kind: z.literal('choice'),
    options: z
      .array(jevName(JEV_API_COPY.optionName))
      .min(1, JEV_COPY.testOptionsEmpty)
      .max(JEV_API_LIMITS.choiceOptionsMax),
    minConfidence: probability.optional(),
  }),
  z.strictObject({
    kind: z.literal('score'),
    op: z.enum(['atLeast', 'atMost']),
    value: z.number().int().min(1).max(JEV_API_LIMITS.scoreLevelsMax),
  }),
]);
export type JevAnswerTest = z.infer<typeof jevAnswerTestSchema>;

/** A Jev question condition: the question (by name) and the test its answer must pass. */
export const jevQuestionConditionSchema = z
  .strictObject({
    name: jevName(JEV_API_COPY.questionName),
    question: jevRuleQuestionSchema,
    test: jevAnswerTestSchema,
  })
  .superRefine((cfg, ctx) => {
    if (cfg.test.kind !== cfg.question.type) {
      ctx.addIssue({ code: 'custom', path: ['test'], message: JEV_COPY.testMismatch });
      return;
    }
    if (cfg.test.kind === 'choice' && cfg.question.type === 'choice') {
      const known = cfg.question.criteria;
      for (const [i, option] of cfg.test.options.entries()) {
        if (!Object.hasOwn(known, option)) {
          ctx.addIssue({
            code: 'custom',
            path: ['test', 'options', i],
            message: JEV_COPY.testOptionUnknown(option),
          });
        }
      }
    }
    if (cfg.test.kind === 'score' && cfg.question.type === 'score') {
      const levels = cfg.question.criteria.length;
      if (cfg.test.value > levels) {
        ctx.addIssue({
          code: 'custom',
          path: ['test', 'value'],
          message: JEV_COPY.testScoreRange(levels),
        });
      }
    }
  });
export type JevQuestionCondition = z.infer<typeof jevQuestionConditionSchema>;

/** Default test for a new question of a type. */
export function defaultJevTest(question: JevRuleQuestion): JevAnswerTest {
  switch (question.type) {
    case 'noul':
      return { kind: 'noul', answer: 'yes', atLeast: 0.5 };
    case 'choice':
      return { kind: 'choice', options: Object.keys(question.criteria).slice(0, 1) };
    case 'score':
      return { kind: 'score', op: 'atLeast', value: Math.min(2, question.criteria.length) };
  }
}

/** True when the answer passes the test; an answer of another type never passes. */
export function jevAnswerPasses(test: JevAnswerTest, answer: JevAnswer): boolean {
  if (test.kind === 'noul' && answer.type === 'noul') {
    const p = test.answer === 'yes' ? answer.noul : 1 - answer.noul;
    return p >= test.atLeast;
  }
  if (test.kind === 'choice' && answer.type === 'choice') {
    if (!test.options.includes(answer.choice)) return false;
    return test.minConfidence === undefined || answer.confidence >= test.minConfidence;
  }
  if (test.kind === 'score' && answer.type === 'score') {
    return test.op === 'atLeast' ? answer.score >= test.value : answer.score <= test.value;
  }
  return false;
}

/** The question as Jev receives it, with its instructions already rendered. */
export function jevApiQuestion(
  question: JevRuleQuestion,
  instructions: string | null,
): JevQuestion {
  const text = instructions?.trim() ? { instructions: instructions.trim() } : {};
  switch (question.type) {
    case 'noul':
      return {
        type: 'noul',
        ...text,
        ...(question.criteria ? { criteria: question.criteria } : {}),
      };
    case 'choice':
      return { type: 'choice', ...text, criteria: question.criteria };
    case 'score':
      return { type: 'score', ...text, criteria: question.criteria };
  }
}

const sameQuestion = (a: JevRuleQuestion, b: JevRuleQuestion) =>
  JSON.stringify(a) === JSON.stringify(b);

/** One rule: when the event (and its conditions) match, then the action. */
export const jevRuleSchema = z.strictObject({
  /** Stable within the Jev, recorded on every turn the rule decides. */
  id: z.string().min(1).max(JEV_LIMITS.ruleIdMax).regex(RULE_ID, JEV_COPY.ruleIdInvalid),
  name: trimmed(
    z.string().min(1, JEV_COPY.ruleNameEmpty).max(JEV_LIMITS.ruleNameMax, JEV_COPY.ruleNameLong),
  ),
  /** One of the Jev's subscriptions; absent matches any of them. */
  event: jevEventName.optional(),
  /** `all` conditions must hold, or `any` of them. No conditions always holds. */
  match: z.enum(['all', 'any']),
  conditions: z.array(jevConditionSchema).max(JEV_LIMITS.conditionsMax, JEV_COPY.tooManyConditions),
  /**
   * D-309: Jev questions, combined with the conditions by `match`. Free conditions are checked
   * first; a question is only asked when the rule still depends on it.
   */
  questions: z
    .array(jevQuestionConditionSchema)
    .max(JEV_LIMITS.questionsPerRuleMax, JEV_COPY.tooManyQuestionsInRule)
    .optional(),
  action: jevActionSchema,
});
export type JevRule = z.infer<typeof jevRuleSchema>;

/** The rule set: ordered rules, first match wins; `otherwise` runs when none matches. */
export const jevRulesSchema = z
  .strictObject({
    rules: z.array(jevRuleSchema).max(JEV_LIMITS.rulesMax, JEV_COPY.tooManyRules),
    otherwise: jevActionSchema.nullable(),
  })
  .superRefine((set, ctx) => {
    const seen = new Set<string>();
    // D-309: one name is one question across the agent (asked once per turn), at most 10.
    const questions = new Map<string, JevRuleQuestion>();
    set.rules.forEach((rule, index) => {
      if (seen.has(rule.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['rules', index, 'id'],
          message: JEV_COPY.ruleIdTaken,
        });
      }
      seen.add(rule.id);
      (rule.questions ?? []).forEach((q, qi) => {
        const known = questions.get(q.name);
        if (known && !sameQuestion(known, q.question)) {
          ctx.addIssue({
            code: 'custom',
            path: ['rules', index, 'questions', qi, 'name'],
            message: JEV_COPY.questionNameClash(q.name),
          });
          return;
        }
        if (!known && questions.size >= JEV_LIMITS.questionsMax) {
          ctx.addIssue({
            code: 'custom',
            path: ['rules', index, 'questions', qi],
            message: JEV_COPY.tooManyQuestions,
          });
          return;
        }
        questions.set(q.name, q.question);
      });
    });
  });
export type JevRules = z.infer<typeof jevRulesSchema>;
export type JevRulesInput = z.input<typeof jevRulesSchema>;

/** A rule set with no rules and no otherwise rule. */
export const emptyJevRules = (): JevRules => ({ rules: [], otherwise: null });

/** Stored rules read back (a row that does not parse reads as no rules, never as a crash). */
export function readJevRules(value: unknown): JevRules {
  const parsed = jevRulesSchema.safeParse(value);
  return parsed.success ? parsed.data : { rules: [], otherwise: null };
}

/** Event names a rule set names, with the first rule naming each. */
export function jevRuleEvents(rules: JevRules): Map<string, string> {
  const out = new Map<string, string>();
  for (const rule of rules.rules) {
    if (rule.event && !out.has(rule.event)) out.set(rule.event, rule.name);
  }
  return out;
}

/** Contract names a rule set calls, with the first rule (or "Otherwise") calling each. */
export function jevRuleContracts(rules: JevRules): Map<string, string> {
  const out = new Map<string, string>();
  for (const rule of rules.rules) {
    if (rule.action.kind === 'contract' && !out.has(rule.action.contract)) {
      out.set(rule.action.contract, rule.name);
    }
  }
  if (rules.otherwise?.kind === 'contract' && !out.has(rules.otherwise.contract)) {
    out.set(rules.otherwise.contract, 'Otherwise');
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Service inputs and views

const nameSchema = trimmed(
  z
    .string()
    .min(3, 'Name needs at least 3 characters.')
    .max(80, 'Names can be at most 80 characters.'),
);
const purposeSchema = trimmed(z.string().max(500, 'Purposes can be at most 500 characters.'));
const subscribesSchema = z
  .array(
    trimmed(
      z
        .string()
        .max(EVENT_NAME_MAX_LENGTH, 'Listens to must be an event name like guest.message.received')
        .regex(EVENT_NAME_PATTERN, 'Listens to must be an event name like guest.message.received'),
    ),
  )
  .max(20, 'A Jev can listen to at most 20 events.')
  .transform((names) => [...new Set(names)]);

/** New Jev (D-256): name, purpose, what it listens to, the contracts it may call and its rules. */
export const createJevSchema = z.strictObject({
  name: nameSchema,
  purpose: purposeSchema.optional(),
  subscribes: subscribesSchema.optional(),
  contractIds: z
    .array(z.string().min(1).max(100))
    .max(50, 'A Jev can be granted at most 50 contracts.')
    .transform((ids) => [...new Set(ids)])
    .optional(),
  rules: jevRulesSchema.optional(),
  confirmHighRisk: z.boolean().optional(),
});
export type CreateJevInput = z.input<typeof createJevSchema>;

/** Rules tab (and the name and purpose in the header form). */
export const updateJevSchema = z.strictObject({
  expectedUpdatedAt: z.string().min(1).max(40),
  name: nameSchema,
  purpose: purposeSchema,
  rules: jevRulesSchema,
  /** D-261: the note on the version this save creates. */
  note: agentVersionNoteSchema.optional(),
});
export type UpdateJevInput = z.input<typeof updateJevSchema>;

/** Access and Subscriptions tabs, saved as one set (a Jev reads no knowledge). */
export const setJevAccessSchema = z.strictObject({
  expectedUpdatedAt: z.string().min(1).max(40),
  contractIds: z
    .array(z.string().min(1).max(100))
    .max(50, 'A Jev can be granted at most 50 contracts.')
    .transform((ids) => [...new Set(ids)]),
  subscribes: subscribesSchema,
  confirmHighRisk: z.boolean().optional(),
  /** D-261: the note on the version this save creates. */
  note: agentVersionNoteSchema.optional(),
});
export type SetJevAccessInput = z.input<typeof setJevAccessSchema>;

/** A Jev as stored, with its grants and subscriptions. */
export interface JevDetail {
  kind: 'jev';
  id: string;
  workspaceId: string;
  name: string;
  purpose: string;
  status: AgentStatus;
  rules: JevRules;
  contracts: AgentContractRef[];
  subscribes: string[];
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------------------------
// Evaluation (pure)

/** Which rule decided a turn, stored on the turn (`agent_turns.jev_match`) and its ledger entry. */
export const jevMatchSchema = z.strictObject({
  /** The rule's ID; null when nothing matched or the otherwise rule decided. */
  ruleId: z.string().max(JEV_LIMITS.ruleIdMax).nullable(),
  /** 1-based position of the rule; null when nothing matched or the otherwise rule decided. */
  position: z.number().int().min(1).max(JEV_LIMITS.rulesMax).nullable(),
  name: z.string().max(JEV_LIMITS.ruleNameMax).nullable(),
  /** The otherwise rule decided. */
  otherwise: z.boolean(),
  action: z.enum(JEV_ACTION_KINDS).nullable(),
  /** Paths and codes only, never values (no personal data). */
  warnings: z.array(z.string().max(JEV_LIMITS.warningChars)).max(JEV_LIMITS.warningsMax),
  /**
   * D-309: Jev's answers to the questions the turn asked (type, value, confidence; never the
   * state), and the versioned model that answered. Absent when Jev was not asked.
   */
  jev: z
    .strictObject({
      model: z.string().max(100),
      answers: z.record(z.string().max(JEV_API_LIMITS.questionNameMax), jevStoredAnswerSchema),
    })
    .optional(),
});
export type JevMatch = z.infer<typeof jevMatchSchema>;

/** Reads a stored match back; null for an LLM turn or a value that does not parse. */
export function readJevMatch(value: unknown): JevMatch | null {
  if (value === null || value === undefined) return null;
  const parsed = jevMatchSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** `Rule 2 (Late checkout)`, `Otherwise` or `No rule matched`, for logs of the console. */
export function jevMatchLabel(match: JevMatch): string {
  if (match.otherwise) return 'Otherwise';
  if (match.position === null) return 'No rule matched';
  return `Rule ${match.position}${match.name ? ` (${match.name})` : ''}`;
}

/**
 * Tests a compiled pattern against text. The engine passes one that stops after a time limit and
 * answers null (D-258); the default runs the test directly (patterns were checked on save).
 */
export type PatternTest = (pattern: RegExp, text: string) => boolean | null;

const directTest: PatternTest = (pattern, text) => pattern.test(text);

export interface JevEvaluation {
  /** The rule that decided, or the otherwise rule, or none. */
  match: JevMatch;
  /** The action to take; null when nothing matched and there is no otherwise rule. */
  action: JevAction | null;
}

/** Strings as they are; finite numbers and booleans as JSON text; anything else is null. */
function comparable(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

const fold = (text: string, ignoreCase: boolean) =>
  ignoreCase ? text.toLocaleLowerCase('en-GB') : text;

interface Check {
  result: boolean;
  warning: string | null;
}

function checkCondition(condition: JevCondition, data: unknown, test: PatternTest): Check {
  const parsed = parsePath(condition.field);
  if (!parsed.ok)
    return { result: false, warning: `unreadable field ${condition.field.slice(0, 100)}` };
  const path: DataPath = parsed.path;
  const lookup = lookupSegments(data, [path.root, ...path.segments]);
  const value = lookup.found ? lookup.value : null;
  const ignoreCase = condition.ignoreCase === true;
  const label = formatPath({ root: 'data', segments: [path.root, ...path.segments] });
  switch (condition.op) {
    case 'exists':
      return { result: lookup.found && value !== null && value !== '', warning: null };
    case 'eq':
    case 'neq': {
      const text = comparable(value);
      const expected = typeof condition.value === 'string' ? condition.value : '';
      const equal = text !== null && fold(text, ignoreCase) === fold(expected, ignoreCase);
      return { result: condition.op === 'eq' ? equal : !equal, warning: null };
    }
    case 'in': {
      const text = comparable(value);
      const list = Array.isArray(condition.value) ? condition.value : [];
      return {
        result: text !== null && list.some((v) => fold(v, ignoreCase) === fold(text, ignoreCase)),
        warning: null,
      };
    }
    case 'contains': {
      const needle = fold(typeof condition.value === 'string' ? condition.value : '', ignoreCase);
      if (Array.isArray(value)) {
        return {
          result: value.some((item) => {
            const text = comparable(item);
            return text !== null && fold(text, ignoreCase) === needle;
          }),
          warning: null,
        };
      }
      const text = comparable(value);
      return { result: text !== null && fold(text, ignoreCase).includes(needle), warning: null };
    }
    case 'matches': {
      const text = comparable(value);
      if (text === null) return { result: false, warning: null };
      const source = typeof condition.value === 'string' ? condition.value : '';
      if (patternProblem(source)) return { result: false, warning: `pattern refused on ${label}` };
      const pattern = new RegExp(source, ignoreCase ? 'iu' : 'u');
      const outcome = test(pattern, text.slice(0, JEV_LIMITS.patternInputMax));
      if (outcome === null) return { result: false, warning: `pattern took too long on ${label}` };
      return { result: outcome, warning: null };
    }
  }
}

/** Jev's answers to the turn's questions, by name (D-309); absent when Jev was not asked. */
export type JevAnswers = Readonly<Record<string, JevAnswer>>;

function questionPasses(
  q: JevQuestionCondition,
  answers: JevAnswers | undefined,
  warnings: string[],
): boolean {
  const answer = answers && Object.hasOwn(answers, q.name) ? answers[q.name] : undefined;
  if (!answer) {
    warnings.push(answers ? JEV_COPY.questionUnanswered(q.name) : JEV_COPY.questionSkipped(q.name));
    return false;
  }
  return jevAnswerPasses(q.test, answer);
}

function ruleMatches(
  rule: JevRule,
  event: { name: string; data: unknown },
  test: PatternTest,
  warnings: string[],
  answers: JevAnswers | undefined,
): boolean {
  if (rule.event !== undefined && rule.event !== event.name) return false;
  const questions = rule.questions ?? [];
  if (rule.conditions.length === 0 && questions.length === 0) return true;
  // Free checks first (D-309), then Jev's answers. Short-circuit like the words say: all stops at
  // the first false, any at the first true.
  for (const condition of rule.conditions) {
    const check = checkCondition(condition, event.data, test);
    if (check.warning) warnings.push(check.warning);
    if (rule.match === 'all' && !check.result) return false;
    if (rule.match === 'any' && check.result) return true;
  }
  for (const question of questions) {
    const passes = questionPasses(question, answers, warnings);
    if (rule.match === 'all' && !passes) return false;
    if (rule.match === 'any' && passes) return true;
  }
  return rule.match === 'all';
}

/** A question to ask Jev for a turn: its name and definition (instructions not yet rendered). */
export interface PlannedJevQuestion {
  name: string;
  question: JevRuleQuestion;
}

/**
 * D-309: the Jev questions the first-match evaluation may need, in rule order, asked together in
 * one request. Rules are walked in order with their free checks only: a rule that cannot match on
 * its free checks adds nothing; a rule that matches on free checks alone ends the walk (later
 * rules never decide); otherwise its questions are added and the walk goes on, because Jev's
 * answer may fail the rule. Asking once costs the state's tokens once; a question a later rule
 * needs is sometimes asked in vain.
 */
export function planJevQuestions(
  rules: JevRules,
  event: { name: string; data: unknown },
  options: { test?: PatternTest } = {},
): PlannedJevQuestion[] {
  const test = options.test ?? directTest;
  const planned = new Map<string, JevRuleQuestion>();
  for (const rule of rules.rules) {
    if (rule.event !== undefined && rule.event !== event.name) continue;
    const questions = rule.questions ?? [];
    let anyTrue = false;
    let allTrue = true;
    for (const condition of rule.conditions) {
      const check = checkCondition(condition, event.data, test);
      if (check.result) anyTrue = true;
      else allTrue = false;
      if (rule.match === 'all' && !check.result) break;
      if (rule.match === 'any' && check.result) break;
    }
    if (rule.match === 'all') {
      if (!allTrue) continue;
      if (questions.length === 0) break;
    } else {
      if (anyTrue || (rule.conditions.length === 0 && questions.length === 0)) break;
      if (questions.length === 0) continue;
    }
    for (const q of questions) if (!planned.has(q.name)) planned.set(q.name, q.question);
  }
  return [...planned].map(([name, question]) => ({ name, question }));
}

/**
 * Evaluates the rules against an event (D-256): the first rule whose event and conditions match
 * decides; else the otherwise rule; else nothing. Deterministic for a given event, rule set and
 * Jev answers (bar a pattern the engine stops for taking too long, which counts as not matching,
 * D-258). A question without an answer fails its test, with a warning naming the question.
 */
export function evaluateJevRules(
  rules: JevRules,
  event: { name: string; data: unknown },
  options: { test?: PatternTest; answers?: JevAnswers } = {},
): JevEvaluation {
  const test = options.test ?? directTest;
  const warnings: string[] = [];
  const cap = () => [...new Set(warnings)].slice(0, JEV_LIMITS.warningsMax);
  for (const [index, rule] of rules.rules.entries()) {
    if (ruleMatches(rule, event, test, warnings, options.answers)) {
      return {
        match: {
          ruleId: rule.id,
          position: index + 1,
          name: rule.name,
          otherwise: false,
          action: rule.action.kind,
          warnings: cap(),
        },
        action: rule.action,
      };
    }
  }
  if (rules.otherwise) {
    return {
      match: {
        ruleId: null,
        position: null,
        name: null,
        otherwise: true,
        action: rules.otherwise.kind,
        warnings: cap(),
      },
      action: rules.otherwise,
    };
  }
  return {
    match: {
      ruleId: null,
      position: null,
      name: null,
      otherwise: false,
      action: null,
      warnings: cap(),
    },
    action: null,
  };
}

/** True when any rule asks Jev a question (the agent needs a Jev API key to decide). */
export const jevRulesAskJev = (rules: JevRules): boolean =>
  rules.rules.some((rule) => (rule.questions ?? []).length > 0);

export type RenderedJevAction =
  | { kind: 'reply'; text: string; warnings: TemplateWarning[] }
  | {
      kind: 'contract';
      contract: string;
      data: Record<string, unknown>;
      warnings: TemplateWarning[];
    }
  | { kind: 'nothing'; warnings: TemplateWarning[] };

/**
 * Renders an action's templates against the event (`{{ event.data.x }}`). A reply is text cut to
 * the reply limit; contract fields keep a lone placeholder's JSON type and leave out blank
 * templates. Missing paths render as null with a warning naming the path, never a value.
 */
export function renderJevAction(action: JevAction, event: unknown): RenderedJevAction {
  if (action.kind === 'nothing') return { kind: 'nothing', warnings: [] };
  const context = { event };
  if (action.kind === 'reply') {
    const rendered = renderTemplateText(action.text, context);
    return {
      kind: 'reply',
      text: rendered.value.trim().slice(0, JEV_LIMITS.replyMax),
      warnings: [...rendered.warnings],
    };
  }
  const data: Record<string, unknown> = {};
  const warnings: TemplateWarning[] = [];
  const seen = new Set<string>();
  for (const [key, template] of Object.entries(action.fields)) {
    if (template.trim() === '') continue;
    const rendered = renderTemplate(template, context);
    Object.defineProperty(data, key, {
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
  return { kind: 'contract', contract: action.contract, data, warnings };
}
