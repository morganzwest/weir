import { JEV_COPY, settingTypeOf } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { valueSchemaContext } from '../flow-builder/value-picker';
import {
  canAddQuestion,
  checkRulesDraft,
  contractSetting,
  emptyAction,
  fromRulesDraft,
  jevPickerScope,
  moved,
  newDraftCondition,
  newDraftRule,
  newRuleQuestion,
  nextRuleId,
  type RulesDraft,
  rulesErrorsOf,
  toRulesDraft,
} from './jev-form';

// D-256: the Jev rules editor's draft, checks and value picker scope.

const ISSUE = {
  id: 'ctr_01h455vb4pex5vsknk084sn001',
  name: 'guest.issue.report',
  title: 'Report a fault',
  version: 2,
  risk: 'low' as const,
  status: 'active',
  fields: [
    { name: 'unit', type: 'string', required: true, description: '' },
    { name: 'nights', type: 'number', required: false, description: '' },
  ],
};

describe('Jev rules draft', () => {
  it('round-trips stored rules, with list values comma separated', () => {
    const stored = {
      rules: [
        {
          id: 'late',
          name: 'Late check-out',
          event: 'guest.message.received',
          match: 'any' as const,
          conditions: [
            { field: 'message', op: 'contains' as const, value: 'late', ignoreCase: true },
            { field: 'unit', op: 'in' as const, value: ['4.12', '4.14'] },
            { field: 'reservationId', op: 'exists' as const },
          ],
          action: { kind: 'reply' as const, text: 'Check-out is at 11.' },
        },
      ],
      otherwise: null,
    };
    const draft = toRulesDraft(stored);
    expect(draft.rules[0]?.conditions[1]?.value).toBe('4.12, 4.14');
    expect(draft.otherwise.kind).toBe('nothing');
    expect(fromRulesDraft(draft)).toEqual(stored);
  });

  it('leaves out blank contract fields and an event of any', () => {
    const rule = newDraftRule([]);
    rule.action = {
      ...emptyAction('contract'),
      contract: ISSUE.name,
      fields: { unit: '4.12', nights: ' ' },
    };
    const out = fromRulesDraft({ rules: [rule], otherwise: emptyAction('nothing') });
    expect(out.rules[0]).not.toHaveProperty('event');
    expect(out.rules[0]?.action).toEqual({
      kind: 'contract',
      contract: ISSUE.name,
      fields: { unit: '4.12' },
    });
  });

  it('numbers new rules after the ones there and moves rows', () => {
    expect(nextRuleId([{ id: 'rule-2' }, { id: 'x' }])).toBe('rule-3');
    expect(nextRuleId([{ id: 'rule-1' }])).toBe('rule-2');
    expect(moved(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(moved(['a', 'b'], 0, -1)).toEqual(['a', 'b']);
  });

  it('checks the draft with the service schema, keyed by path within the rules', () => {
    const rule = newDraftRule([]);
    rule.conditions = [{ ...newDraftCondition(), field: 'message', op: 'matches', value: '(a+)+' }];
    const draft: RulesDraft = { rules: [rule], otherwise: emptyAction('nothing') };
    const result = checkRulesDraft(draft);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors)).toEqual(
      expect.arrayContaining(['rules.0.conditions.0.value', 'rules.0.action.text']),
    );
    expect(result.errors['rules.0.action.text']).toBe(JEV_COPY.replyEmpty);
  });

  it('maps the service field errors to the editor paths', () => {
    expect(
      rulesErrorsOf({ 'rules.rules.0.event': 'No', name: 'Name', 'rules.otherwise': 'Bad' }),
    ).toEqual({ 'rules.0.event': 'No', otherwise: 'Bad' });
  });
});

describe('Jev questions of a rule (D-309)', () => {
  const stored = {
    rules: [
      {
        id: 'urgent',
        name: 'Urgent',
        match: 'all' as const,
        conditions: [],
        questions: [
          {
            name: 'is_urgent',
            question: {
              type: 'noul' as const,
              instructions: 'Is {{ event.data.message }} urgent?',
            },
            test: { kind: 'noul' as const, answer: 'yes' as const, atLeast: 0.7 },
          },
          {
            name: 'kind',
            question: {
              type: 'choice' as const,
              criteria: { repair: 'Something is broken', clean: 'Needs cleaning' },
            },
            test: { kind: 'choice' as const, options: ['repair'] },
          },
        ],
        action: { kind: 'reply' as const, text: 'On our way.' },
      },
    ],
    otherwise: null,
  };

  /** The rule's draft questions (the stored rules have one rule with two questions). */
  const questionsOf = (draft: RulesDraft) => {
    const rule = draft.rules[0];
    const [first, second] = rule?.questions ?? [];
    if (!rule || !first || !second) throw new Error('expected one rule with two questions');
    return { rule, first, second };
  };

  it('round-trips the questions and their tests', () => {
    expect(fromRulesDraft(toRulesDraft(stored))).toEqual(stored);
  });

  it('stores no questions key for a rule without any', () => {
    const draft = toRulesDraft({
      ...stored,
      rules: stored.rules.map((rule) => ({ ...rule, questions: [] })),
    });
    expect(fromRulesDraft(draft).rules[0]).not.toHaveProperty('questions');
  });

  it('names a new question past every name in the rules', () => {
    const draft = toRulesDraft(stored);
    const { rule, first } = questionsOf(draft);
    first.question.name = 'question_3';
    expect(newRuleQuestion(draft).question.name).toBe('question_4');
    expect(newRuleQuestion(draft).test).toMatchObject({ answer: 'yes', atLeast: 50 });
    expect(canAddQuestion(rule)).toBe(true);
  });

  it('keys question problems by their path within the rules', () => {
    const draft = toRulesDraft(stored);
    const { first, second } = questionsOf(draft);
    first.question.name = 'Bad Name';
    second.test.options = ['missing'];
    const checked = checkRulesDraft(draft);
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(Object.keys(checked.errors)).toEqual(
      expect.arrayContaining(['rules.0.questions.0.name', 'rules.0.questions.1.test.options.0']),
    );
    expect(checked.errors['rules.0.questions.1.test.options.0']).toBe(
      JEV_COPY.testOptionUnknown('missing'),
    );
  });
});

describe('jevPickerScope', () => {
  it('types contract fields and offers the event only', () => {
    const action = { ...emptyAction('contract'), contract: ISSUE.name };
    const { node, context } = jevPickerScope('guest.issue.report', action, [ISSUE]);
    expect(context.draft.trigger).toMatchObject({ kind: 'contract', contractId: ISSUE.id });
    const ctx = valueSchemaContext(context.draft, context.catalog);
    expect(settingTypeOf(node, contractSetting('nights'), ctx)).toBe('number');
    expect(settingTypeOf(node, contractSetting('unit'), ctx)).toBe('text');
  });

  it('uses an undeclared event for a reply to any event', () => {
    const { node, context } = jevPickerScope('', emptyAction('reply'), []);
    expect(context.draft.trigger.kind).toBe('event');
    expect(node.type).toBe('message');
  });
});
