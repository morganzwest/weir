// The Jev rules editor's pure logic (D-256): the editable draft of a rule set, its conversion to
// and from the stored rules, new rule IDs, the client-side check with the service's own schema
// and copy, and the synthetic flow scope the value picker reads (`{{ event.* }}` only). The
// service checks again, including subscriptions and grants.

import {
  blankFlowDraft,
  type FlowDraft,
  JEV_LIMITS,
  type JevAction,
  type JevActionKind,
  type JevOp,
  type JevRules,
  type JevRulesInput,
  jevRulesSchema,
} from '@weir/schemas';
import type { InspectorCatalog } from '../flow-builder/inspector-catalog';
import type { BuilderContext, BuilderNode } from '../flow-builder/registry';
import {
  type DraftJevTest,
  type DraftQuestion,
  newDraftQuestion,
  questionFromDraft,
  questionToDraft,
  testFromDraft,
  testToDraft,
} from './decision-agents';

/** A Jev question a rule asks after its conditions (D-309), with the test on its answer. */
export interface DraftRuleQuestion {
  question: DraftQuestion;
  test: DraftJevTest;
}

export interface DraftCondition {
  key: string;
  field: string;
  op: JevOp;
  /** One value; for `in`, comma separated (line breaks also split). */
  value: string;
  ignoreCase: boolean;
}

export interface DraftAction {
  kind: JevActionKind;
  text: string;
  contract: string;
  fields: Record<string, string>;
}

export interface DraftRule {
  key: string;
  id: string;
  name: string;
  /** '' means any event the Jev listens to. */
  event: string;
  match: 'all' | 'any';
  conditions: DraftCondition[];
  /** D-309: asked only when the conditions match; every test must pass. */
  questions: DraftRuleQuestion[];
  action: DraftAction;
}

export interface RulesDraft {
  rules: DraftRule[];
  /** What happens when no rule matches; `nothing` stores no otherwise rule. */
  otherwise: DraftAction;
}

/** A contract the rules may call, with the fields of its live version. */
export interface JevContractChoice {
  id: string;
  name: string;
  title: string;
  version: number;
  risk: 'low' | 'medium' | 'high';
  status: string;
  fields: readonly {
    name: string;
    type: string;
    required: boolean;
    description: string;
  }[];
}

let keySeq = 0;
/** A React key for a new row (not stored). */
const draftKey = (prefix: string) => {
  keySeq += 1;
  return `${prefix}${keySeq}`;
};

export const emptyAction = (kind: JevActionKind = 'reply'): DraftAction => ({
  kind,
  text: '',
  contract: '',
  fields: {},
});

function actionToDraft(action: JevAction | null): DraftAction {
  if (!action || action.kind === 'nothing') return emptyAction('nothing');
  if (action.kind === 'reply') return { ...emptyAction('reply'), text: action.text };
  return { ...emptyAction('contract'), contract: action.contract, fields: { ...action.fields } };
}

export function toRulesDraft(rules: JevRules): RulesDraft {
  return {
    rules: rules.rules.map((rule) => ({
      key: draftKey('r'),
      id: rule.id,
      name: rule.name,
      event: rule.event ?? '',
      match: rule.match,
      conditions: rule.conditions.map((c) => ({
        key: draftKey('c'),
        field: c.field,
        op: c.op,
        // The value box is one line, so a list shows comma separated.
        value: Array.isArray(c.value) ? c.value.join(', ') : (c.value ?? ''),
        ignoreCase: c.ignoreCase ?? false,
      })),
      questions: (rule.questions ?? []).map((q) => ({
        question: questionToDraft(q.name, q.question),
        test: testToDraft(q.test),
      })),
      action: actionToDraft(rule.action),
    })),
    otherwise: actionToDraft(rules.otherwise),
  };
}

const listValues = (text: string) =>
  text
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter((v) => v !== '');

function actionFromDraft(action: DraftAction): JevAction {
  if (action.kind === 'reply') return { kind: 'reply', text: action.text };
  if (action.kind === 'contract') {
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(action.fields)) {
      if (value.trim() !== '') fields[key] = value;
    }
    return { kind: 'contract', contract: action.contract, fields };
  }
  return { kind: 'nothing' };
}

/** The rules as the service takes them. */
export function fromRulesDraft(draft: RulesDraft): JevRulesInput {
  return {
    rules: draft.rules.map((rule) => ({
      id: rule.id,
      name: rule.name,
      ...(rule.event !== '' ? { event: rule.event } : {}),
      match: rule.match,
      conditions: rule.conditions.map((c) => ({
        field: c.field.trim(),
        op: c.op,
        ...(c.op === 'exists'
          ? {}
          : c.op === 'in'
            ? { value: listValues(c.value) }
            : { value: c.value }),
        ...(c.ignoreCase && c.op !== 'exists' ? { ignoreCase: true } : {}),
      })),
      ...(rule.questions.length === 0
        ? {}
        : {
            questions: rule.questions.map(({ question, test }) => ({
              name: question.name.trim(),
              question: questionFromDraft(question),
              test: testFromDraft(question.type, test),
            })),
          }),
      action: actionFromDraft(rule.action),
    })),
    otherwise: draft.otherwise.kind === 'nothing' ? null : actionFromDraft(draft.otherwise),
  };
}

/** The first `rule-n` not taken. */
export function nextRuleId(rules: readonly { id: string }[]): string {
  const taken = new Set(rules.map((r) => r.id));
  for (let n = rules.length + 1; ; n += 1) {
    const id = `rule-${n}`;
    if (!taken.has(id)) return id;
  }
}

export function newDraftRule(rules: readonly { id: string }[]): DraftRule {
  return {
    key: draftKey('r'),
    id: nextRuleId(rules),
    name: `Rule ${rules.length + 1}`,
    event: '',
    match: 'all',
    conditions: [],
    questions: [],
    action: emptyAction('reply'),
  };
}

export const newDraftCondition = (): DraftCondition => ({
  key: draftKey('c'),
  field: '',
  op: 'contains',
  value: '',
  ignoreCase: true,
});

/** Moves the item at `from` by `by` places (no-op at the ends). */
export function moved<T>(items: readonly T[], from: number, by: -1 | 1): T[] {
  const to = from + by;
  if (to < 0 || to >= items.length) return [...items];
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item as T);
  return next;
}

/**
 * Checks the draft with the service's schema. Errors are keyed by path within the rules
 * (`rules.0.name`, `otherwise.text`), as the editor shows them; the first issue per path wins.
 */
export function checkRulesDraft(
  draft: RulesDraft,
): { ok: true; rules: JevRules } | { ok: false; errors: Record<string, string> } {
  const parsed = jevRulesSchema.safeParse(fromRulesDraft(draft));
  if (parsed.success) return { ok: true, rules: parsed.data };
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const path = issue.path.map(String).join('.') || 'rules';
    if (!(path in errors)) errors[path] = issue.message;
  }
  return { ok: false, errors };
}

/** Server field errors (`rules.rules.0.event`) as the editor's paths (`rules.0.event`). */
export function rulesErrorsOf(fieldErrors: Record<string, string> | undefined) {
  const errors: Record<string, string> = {};
  for (const [path, message] of Object.entries(fieldErrors ?? {})) {
    if (path.startsWith('rules.')) errors[path.slice('rules.'.length)] = message;
  }
  return errors;
}

export const canAddRule = (draft: RulesDraft) => draft.rules.length < JEV_LIMITS.rulesMax;

/** Every question name used across the rules (a name may be reused for the same question). */
export const draftQuestionNames = (draft: RulesDraft) =>
  draft.rules.flatMap((r) => r.questions.map((q) => q.question.name));

export const canAddQuestion = (rule: DraftRule) =>
  rule.questions.length < JEV_LIMITS.questionsPerRuleMax;

/** A new question for a rule, named so it does not clash with any in the rules. */
export function newRuleQuestion(draft: RulesDraft): DraftRuleQuestion {
  return { question: newDraftQuestion(draftQuestionNames(draft)), test: testToDraft(undefined) };
}
export const canAddCondition = (rule: DraftRule) =>
  rule.conditions.length < JEV_LIMITS.conditionsMax;

/** The cfg key the picker types a contract field by (`data.<field>` of an emit step). */
export const contractSetting = (field: string) => `data.${field}`;
/** The cfg key of a reply (a message step's template). */
export const REPLY_SETTING = 'template';

/**
 * The value picker's scope for one action (D-256): a synthetic draft whose trigger is the rule's
 * event (typed when it is a contract) and one step for the action (a message step for a reply,
 * an emit step for a contract call), so the flow builder's picker offers `{{ event.* }}` with the
 * contract's types. Nothing here is stored.
 */
export function jevPickerScope(
  event: string,
  action: DraftAction,
  contracts: readonly JevContractChoice[],
): { node: BuilderNode; context: BuilderContext } {
  const triggerContract = event ? contracts.find((c) => c.name === event) : undefined;
  const base = blankFlowDraft(
    triggerContract
      ? { kind: 'contract', name: event, contractId: triggerContract.id }
      : { kind: 'event', name: event || 'Any event it listens to' },
  );
  const node: BuilderNode =
    action.kind === 'contract'
      ? {
          id: 'n2',
          type: 'emit',
          name: 'This rule',
          x: 400,
          y: 200,
          cfg: { event: action.contract, data: action.fields },
        }
      : {
          id: 'n2',
          type: 'message',
          name: 'This rule',
          x: 400,
          y: 200,
          cfg: { channel: 'webchat', to: '', template: action.text },
        };
  const draft: FlowDraft = {
    ...base,
    nodes: [...base.nodes, node],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
  const catalog: InspectorCatalog = {
    base: '',
    flowId: '',
    flowName: '',
    contracts: contracts.map((c) => ({
      id: c.id,
      name: c.name,
      title: c.title,
      version: c.version,
      risk: c.risk,
      status: c.status,
      agentNames: [],
      fields: c.fields as InspectorCatalog['contracts'][number]['fields'],
    })),
    agents: [],
    knowledgeSources: [],
    connections: [],
    flows: [],
  };
  return { node, context: { draft, agents: [], catalog } };
}
