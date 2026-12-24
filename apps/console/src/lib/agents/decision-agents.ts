// Decision agents in the console (D-307, D-309): agents that follow rules you write, with an
// engine the organisation has set up in Settings > Model providers (today Jev, TypeSafe's decision
// model, billed per input token on the organisation's TypeSafe key). A rule checks the event's
// data for free and may ask Jev typed questions. The Agents page has a "Decision agents" tab only
// while at least one engine is set up.

import {
  DECISION_ENGINE_LABELS,
  type DecisionEngineId,
  JEV_API_LIMITS,
  JEV_MODEL_ALIASES,
  JEV_PROVIDER_ID,
  JEV_PROVIDER_LABEL,
  JEV_QUESTION_TYPE_LABELS,
  type JevAnswer,
  type JevAnswerTest,
  type JevQuestionType,
  type JevRuleQuestion,
  PROVIDER_LABELS,
  type ProviderId,
} from '@weir/schemas';

export type AgentsTab = 'agents' | 'decision';

/**
 * The Agents page tab for `?tab=`: `decision` (and the older `jev`, D-256) opens Decision agents
 * when an engine is set up; anything else, or no engine, opens Agents.
 */
export function agentsTabFromParam(
  value: string | string[] | undefined,
  engines: readonly DecisionEngineId[],
): AgentsTab {
  const tab = Array.isArray(value) ? value[0] : value;
  if (engines.length === 0) return 'agents';
  return tab === 'decision' || tab === 'jev' ? 'decision' : 'agents';
}

const agentsWord = (n: number) => `${n} decision ${n === 1 ? 'agent' : 'agents'}`;

/** What turning an engine off does, for its confirmation dialog. */
export function turnOffConsequence(engine: DecisionEngineId, activeAgents: number): string {
  const label = DECISION_ENGINE_LABELS[engine];
  const paused =
    activeAgents === 0
      ? 'No decision agents are active, so none will be paused.'
      : `${agentsWord(activeAgents)} will be paused and stop acting on events.`;
  return `${paused} Its API key is removed, and agents granted Ask ${label} can no longer use it. While ${label} is off, no one can create or activate a decision agent that uses it. Set it up again to activate them.`;
}

/**
 * The models the model select offers (D-309): the current one, the aliases, then the versions the
 * key can use (newest first as TypeSafe lists them), each once.
 */
export function engineModelOptions(current: string, offered: readonly string[] | null): string[] {
  return [...new Set([current, ...JEV_MODEL_ALIASES, ...(offered ?? [])])];
}

/** The toast after turning an engine off. */
export function turnedOffToast(agentsPaused: number): string {
  return agentsPaused === 0
    ? 'No decision agents were active.'
    : `${agentsWord(agentsPaused)} paused.`;
}

// ---------------------------------------------------------------------------------------------
// Jev questions (D-309): the editable form of a question, shared by the rules builder and the
// flow builder's Jev decision step, the test a rule puts on its answer, and the sentences that
// describe tests and answers.

/** An option of a "One of a list" question. */
export interface DraftOption {
  key: string;
  name: string;
  description: string;
}

/** A level of a score, lowest first. */
export interface DraftLevel {
  key: string;
  text: string;
}

export interface DraftQuestion {
  key: string;
  name: string;
  type: JevQuestionType;
  /** A template reading the event (rules) or the run (flows); '' means none. */
  instructions: string;
  /** Yes or no: what yes and no mean ('' for both means none). */
  yes: string;
  no: string;
  options: DraftOption[];
  levels: DraftLevel[];
}

/** The test a rule puts on the answer, as the form edits it (percentages as whole numbers). */
export interface DraftJevTest {
  answer: 'yes' | 'no';
  atLeast: number;
  options: string[];
  /** null means any confidence. */
  minConfidence: number | null;
  op: 'atLeast' | 'atMost';
  value: number;
}

/** A question as stored, without its name (rules) or with it (flow steps). */
export interface StoredJevQuestion {
  type: JevQuestionType;
  instructions?: string | undefined;
  criteria?: unknown;
}

let questionSeq = 0;
const questionKey = (prefix: string) => {
  questionSeq += 1;
  return `${prefix}${questionSeq}`;
};

export const newDraftOption = (name = '', description = ''): DraftOption => ({
  key: questionKey('o'),
  name,
  description,
});
export const newDraftLevel = (text = ''): DraftLevel => ({ key: questionKey('l'), text });

/** Lower case letters, numbers and _ as the name is typed (`Is urgent` → `is_urgent`). */
export function snakeCaseName(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, JEV_API_LIMITS.questionNameMax);
}

/** The first `question_n` not taken. */
export function nextQuestionName(taken: readonly string[]): string {
  const names = new Set(taken);
  for (let n = taken.length + 1; ; n += 1) {
    const name = `question_${n}`;
    if (!names.has(name)) return name;
  }
}

export function newDraftQuestion(taken: readonly string[]): DraftQuestion {
  return {
    key: questionKey('q'),
    name: nextQuestionName(taken),
    type: 'noul',
    instructions: '',
    yes: '',
    no: '',
    options: [newDraftOption(), newDraftOption()],
    levels: [newDraftLevel(), newDraftLevel()],
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** A stored question as the form edits it; criteria of other types start blank. */
export function questionToDraft(name: string, question: StoredJevQuestion): DraftQuestion {
  const draft = { ...newDraftQuestion([]), name, type: question.type };
  draft.instructions = question.instructions ?? '';
  const criteria = question.criteria;
  if (question.type === 'noul' && isRecord(criteria)) {
    draft.yes = typeof criteria.true === 'string' ? criteria.true : '';
    draft.no = typeof criteria.false === 'string' ? criteria.false : '';
  }
  if (question.type === 'choice' && isRecord(criteria)) {
    draft.options = Object.entries(criteria).map(([option, text]) =>
      newDraftOption(option, typeof text === 'string' ? text : ''),
    );
  }
  if (question.type === 'score' && Array.isArray(criteria)) {
    draft.levels = criteria.map((text) => newDraftLevel(typeof text === 'string' ? text : ''));
  }
  return draft;
}

/**
 * The question as the services take it (without its name). Blank option rows are dropped; a
 * repeated option name keeps its first description. The services check the rest.
 */
export function questionFromDraft(draft: DraftQuestion): JevRuleQuestion {
  const instructions = draft.instructions.trim() === '' ? {} : { instructions: draft.instructions };
  if (draft.type === 'noul') {
    const yes = draft.yes.trim();
    const no = draft.no.trim();
    return {
      type: 'noul',
      ...instructions,
      ...(yes === '' && no === '' ? {} : { criteria: { true: yes, false: no } }),
    };
  }
  if (draft.type === 'choice') {
    const criteria: Record<string, string> = {};
    for (const option of draft.options) {
      const name = option.name.trim();
      if (name === '' && option.description.trim() === '') continue;
      if (!Object.hasOwn(criteria, name)) criteria[name] = option.description;
    }
    return { type: 'choice', ...instructions, criteria };
  }
  return {
    type: 'score',
    ...instructions,
    criteria: draft.levels.map((l) => l.text).filter((text) => text.trim() !== ''),
  };
}

const percent = (p: number) => Math.round(p * 100);

export function testToDraft(test: JevAnswerTest | undefined): DraftJevTest {
  const draft: DraftJevTest = {
    answer: 'yes',
    atLeast: 50,
    options: [],
    minConfidence: null,
    op: 'atLeast',
    value: 2,
  };
  if (!test) return draft;
  if (test.kind === 'noul')
    return { ...draft, answer: test.answer, atLeast: percent(test.atLeast) };
  if (test.kind === 'choice') {
    return {
      ...draft,
      options: [...test.options],
      minConfidence: test.minConfidence === undefined ? null : percent(test.minConfidence),
    };
  }
  return { ...draft, op: test.op, value: test.value };
}

const clampPercent = (n: number) => Math.min(100, Math.max(0, Math.round(n))) / 100;

/** The test for the question's type, from the form. */
export function testFromDraft(type: JevQuestionType, test: DraftJevTest): JevAnswerTest {
  if (type === 'noul')
    return { kind: 'noul', answer: test.answer, atLeast: clampPercent(test.atLeast) };
  if (type === 'choice') {
    return {
      kind: 'choice',
      options: test.options,
      ...(test.minConfidence === null ? {} : { minConfidence: clampPercent(test.minConfidence) }),
    };
  }
  return { kind: 'score', op: test.op, value: test.value };
}

/** Option names of a draft choice question, in order, each once. */
export function draftOptionNames(draft: DraftQuestion): string[] {
  return [...new Set(draft.options.map((o) => o.name.trim()).filter((n) => n !== ''))];
}

const orList = (items: readonly string[]) =>
  items.length <= 1
    ? (items[0] ?? '')
    : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;

/** What a rule's test asks of the answer: `Jev says yes (at least 70%)`. */
export function jevTestSummary(test: JevAnswerTest): string {
  if (test.kind === 'noul') return `Jev says ${test.answer} (at least ${percent(test.atLeast)}%)`;
  if (test.kind === 'choice') {
    const picks = test.options.length === 0 ? 'an option' : orList(test.options);
    const sure =
      test.minConfidence === undefined ? '' : ` (at least ${percent(test.minConfidence)}% sure)`;
    return `Jev picks ${picks}${sure}`;
  }
  return `Jev scores ${test.value} or ${test.op === 'atLeast' ? 'more' : 'less'}`;
}

/** An answer as one line: the value and the confidence. */
function jevAnswerValue(answer: JevAnswer): string {
  if (answer.type === 'noul') return answer.noul >= 0.5 ? 'Yes' : 'No';
  if (answer.type === 'choice') return answer.choice;
  return String(answer.score);
}

const jevConfidenceText = (answer: JevAnswer) => `${percent(answer.confidence)}% sure`;

/** One row of a turn's Jev answers on the Activity tab. */
export interface JevAnswerRow {
  name: string;
  type: string;
  value: string;
  confidence: string;
}

/** The answers of a turn, in the order Jev gave them; empty when Jev was not asked. */
export function jevAnswerRows(jev: { answers: Readonly<Record<string, JevAnswer>> } | undefined) {
  if (!jev) return [];
  return Object.entries(jev.answers).map(
    ([name, answer]): JevAnswerRow => ({
      name,
      type: JEV_QUESTION_TYPE_LABELS[answer.type],
      value: jevAnswerValue(answer),
      confidence: jevConfidenceText(answer),
    }),
  );
}

/**
 * The label of a usage provider (spend, turn detail): a model provider's name, or for D-309
 * `Jev (TypeSafe)`, whose turns and Ask Jev calls are billed on the organisation's TypeSafe key.
 */
export function usageProviderLabel(provider: string): string {
  if (!provider) return 'Unknown';
  if (provider === JEV_PROVIDER_ID) return JEV_PROVIDER_LABEL;
  return PROVIDER_LABELS[provider as ProviderId] ?? provider;
}
