import { describe, expect, it } from 'vitest';
import {
  agentsTabFromParam,
  draftOptionNames,
  engineModelOptions,
  jevAnswerRows,
  jevTestSummary,
  newDraftOption,
  newDraftQuestion,
  nextQuestionName,
  questionFromDraft,
  questionToDraft,
  snakeCaseName,
  testFromDraft,
  testToDraft,
  turnedOffToast,
  turnOffConsequence,
  usageProviderLabel,
} from './decision-agents';

describe('agentsTabFromParam (D-307)', () => {
  it('opens Decision agents for ?tab=decision and the older ?tab=jev when an engine is set up', () => {
    expect(agentsTabFromParam('decision', ['jev'])).toBe('decision');
    expect(agentsTabFromParam('jev', ['jev'])).toBe('decision');
    expect(agentsTabFromParam(['decision', 'agents'], ['jev'])).toBe('decision');
  });

  it('falls back to Agents without an engine or for anything else', () => {
    expect(agentsTabFromParam('decision', [])).toBe('agents');
    expect(agentsTabFromParam('jev', [])).toBe('agents');
    expect(agentsTabFromParam(undefined, ['jev'])).toBe('agents');
    expect(agentsTabFromParam('agents', ['jev'])).toBe('agents');
    expect(agentsTabFromParam('Decision', ['jev'])).toBe('agents');
  });
});

describe('turning an engine off (D-307)', () => {
  it('names how many decision agents will be paused', () => {
    expect(turnOffConsequence('jev', 2)).toBe(
      '2 decision agents will be paused and stop acting on events. Its API key is removed, and agents granted Ask Jev can no longer use it. While Jev is off, no one can create or activate a decision agent that uses it. Set it up again to activate them.',
    );
    expect(turnOffConsequence('jev', 1)).toMatch(/^1 decision agent will be paused/);
    expect(turnOffConsequence('jev', 0)).toMatch(
      /^No decision agents are active, so none will be paused\./,
    );
  });

  it('says what it paused', () => {
    expect(turnedOffToast(0)).toBe('No decision agents were active.');
    expect(turnedOffToast(1)).toBe('1 decision agent paused.');
    expect(turnedOffToast(3)).toBe('3 decision agents paused.');
  });
});

describe('the Jev model select (D-309)', () => {
  it('offers the current model, the aliases, then the versions the key can use, each once', () => {
    expect(engineModelOptions('jev-latest', null)).toEqual(['jev-latest', 'jev-preview']);
    expect(engineModelOptions('jev-2026-05', ['jev-2026-05', 'jev-2026-03'])).toEqual([
      'jev-2026-05',
      'jev-latest',
      'jev-preview',
      'jev-2026-03',
    ]);
  });
});

describe('Jev question drafts (D-309)', () => {
  it('types names as snake_case and numbers new questions past the taken ones', () => {
    expect(snakeCaseName('Is Urgent?')).toBe('is_urgent');
    expect(snakeCaseName('ticket-kind 2')).toBe('ticket_kind_2');
    expect(nextQuestionName([])).toBe('question_1');
    expect(nextQuestionName(['question_2', 'x'])).toBe('question_3');
    expect(newDraftQuestion(['question_1']).name).toBe('question_2');
  });

  it('round-trips each question type', () => {
    const noul = { type: 'noul' as const, instructions: 'Is {{ event.data.message }} urgent?' };
    expect(questionFromDraft(questionToDraft('is_urgent', noul))).toEqual(noul);
    const withMeaning = {
      type: 'noul' as const,
      criteria: { true: 'Needs help now', false: 'Can wait' },
    };
    expect(questionFromDraft(questionToDraft('is_urgent', withMeaning))).toEqual(withMeaning);
    const choice = {
      type: 'choice' as const,
      criteria: { refund: 'Wants money back', rebook: 'Wants another date' },
    };
    expect(questionFromDraft(questionToDraft('kind', choice))).toEqual(choice);
    const score = { type: 'score' as const, criteria: ['Calm', 'Annoyed', 'Furious'] };
    expect(questionFromDraft(questionToDraft('mood', score))).toEqual(score);
  });

  it('drops blank option rows and levels, keeps the first of a repeated option', () => {
    const draft = {
      ...newDraftQuestion([]),
      type: 'choice' as const,
      options: [
        newDraftOption('refund', 'Money back'),
        newDraftOption('', ''),
        newDraftOption('refund', 'Again'),
        newDraftOption('rebook', 'Another date'),
      ],
    };
    expect(questionFromDraft(draft)).toEqual({
      type: 'choice',
      criteria: { refund: 'Money back', rebook: 'Another date' },
    });
    expect(draftOptionNames(draft)).toEqual(['refund', 'rebook']);
  });

  it('round-trips tests with percentages as whole numbers', () => {
    const noul = { kind: 'noul' as const, answer: 'yes' as const, atLeast: 0.7 };
    expect(testToDraft(noul).atLeast).toBe(70);
    expect(testFromDraft('noul', testToDraft(noul))).toEqual(noul);
    const choice = { kind: 'choice' as const, options: ['refund'], minConfidence: 0.6 };
    expect(testFromDraft('choice', testToDraft(choice))).toEqual(choice);
    expect(testFromDraft('choice', testToDraft({ kind: 'choice', options: ['a'] }))).toEqual({
      kind: 'choice',
      options: ['a'],
    });
    const score = { kind: 'score' as const, op: 'atMost' as const, value: 3 };
    expect(testFromDraft('score', testToDraft(score))).toEqual(score);
    expect(testFromDraft('noul', { ...testToDraft(undefined), atLeast: 140 })).toMatchObject({
      atLeast: 1,
    });
  });

  it('says what a test asks of the answer', () => {
    expect(jevTestSummary({ kind: 'noul', answer: 'yes', atLeast: 0.7 })).toBe(
      'Jev says yes (at least 70%)',
    );
    expect(jevTestSummary({ kind: 'noul', answer: 'no', atLeast: 0.5 })).toBe(
      'Jev says no (at least 50%)',
    );
    expect(jevTestSummary({ kind: 'choice', options: ['refund', 'rebook', 'cancel'] })).toBe(
      'Jev picks refund, rebook or cancel',
    );
    expect(jevTestSummary({ kind: 'choice', options: ['refund'], minConfidence: 0.8 })).toBe(
      'Jev picks refund (at least 80% sure)',
    );
    expect(jevTestSummary({ kind: 'choice', options: [] })).toBe('Jev picks an option');
    expect(jevTestSummary({ kind: 'score', op: 'atLeast', value: 3 })).toBe('Jev scores 3 or more');
    expect(jevTestSummary({ kind: 'score', op: 'atMost', value: 2 })).toBe('Jev scores 2 or less');
  });
});

describe("a turn's Jev answers (D-309)", () => {
  it('lists each answer with its type, value and confidence', () => {
    expect(
      jevAnswerRows({
        answers: {
          is_urgent: { type: 'noul', noul: 0.18, confidence: 0.82 },
          kind: { type: 'choice', choice: 'refund', confidence: 0.714 },
          mood: { type: 'score', score: 2, confidence: 0.6 },
        },
      }),
    ).toEqual([
      { name: 'is_urgent', type: 'Yes or no', value: 'No', confidence: '82% sure' },
      { name: 'kind', type: 'One of a list', value: 'refund', confidence: '71% sure' },
      { name: 'mood', type: 'Score', value: '2', confidence: '60% sure' },
    ]);
    expect(jevAnswerRows(undefined)).toEqual([]);
  });
});

describe('usage provider labels (D-309)', () => {
  it("labels Jev's usage with TypeSafe and model providers by their names", () => {
    expect(usageProviderLabel('jev')).toBe('Jev (TypeSafe)');
    expect(usageProviderLabel('anthropic')).toBe('Anthropic');
    expect(usageProviderLabel('someone_new')).toBe('someone_new');
    expect(usageProviderLabel('')).toBe('Unknown');
  });
});
